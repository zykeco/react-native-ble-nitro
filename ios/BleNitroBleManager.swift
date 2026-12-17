import Foundation
import CoreBluetooth
import NitroModules


enum BleErrorDomain {
    /// Must match BLE_NITRO_LIBRARY_DOMAIN in src/errors.ts and the Android BleErrorDomain.LIBRARY.
    static let library = "bleNitro.library"
}

/// Builds a BLENativeError from a library error code enum.
func libraryError(_ code: BleNitroLibraryErrorCode, _ message: String) -> BLENativeError {
    return BLENativeError(domain: BleErrorDomain.library, code: Double(code.rawValue), message: message, libraryCode: code)
}

/// Builds a BLENativeError from a platform NSError, preserving its domain and code.
/// `message` replaces the NSError's localizedDescription when given.
func nativeError(from error: Error, message: String? = nil) -> BLENativeError {
    let nsError = error as NSError
    return BLENativeError(domain: nsError.domain, code: Double(nsError.code), message: message ?? error.localizedDescription, libraryCode: nil)
}

/**
 * iOS implementation of the BLE Nitro Manager
 * Implements the HybridNativeBleNitroSpec protocol for Core Bluetooth operations
 */
public class BleNitroBleManager: HybridNativeBleNitroSpec {

    // MARK: - Private Properties
    private var centralManager: CBCentralManager!
    private var connectedPeripherals: [String: CBPeripheral] = [:]
    private var discoveredPeripherals: [String: CBPeripheral] = [:]
    private var peripheralDelegates: [String: BlePeripheralDelegate] = [:]
    private var intentionalDisconnections: Set<String> = []
    // Peripherals this central manager itself holds connected (didConnect, or restored connected by
    // state restoration). connectedPeripherals also holds peripherals that getConnectedDevices()
    // retrieved from the system; those must still be connected locally before use.
    private var locallyConnectedPeripherals: Set<String> = []
    // Peripherals state restoration handed back with a connect still pending (.connecting): the
    // system kept a connect request from before the relaunch, which no connect() of this process
    // owns. disconnect() cancels such a request. A later connect() takes the request over instead;
    // didConnect / didFailToConnect / didDisconnectPeripheral settle it.
    private var restoredPendingConnects: Set<String> = []
    // connect() calls that arrived while disconnect() was tearing down an established link of this
    // central. They run once didDisconnectPeripheral has settled that teardown.
    private struct DeferredConnect {
        let callback: (Bool, String, BLENativeError?) -> Void
        let disconnectCallback: ((String, Bool, BLENativeError?) -> Void)?
    }
    private var deferredConnects: [String: [DeferredConnect]] = [:]
    private var scanCallback: ((BLEDevice) -> Void)?
    private var stateChangeCallback: ((BLEState) -> Void)?
    private var isCurrentlyScanning = false
    private var currentScanFilter: ScanFilter?
    private var centralManagerDelegate: BleCentralManagerDelegate!

    // One serial queue owns all of this manager's mutable state (the peripheral maps and sets above,
    // the peripheral delegates' callback maps, scan and state callbacks, the central manager).
    // CoreBluetooth delivers central and peripheral delegate callbacks on it (setupCentralManager),
    // and every entry point Nitro calls on the JS thread runs its work on it: callback-based ones
    // asynchronously (onBleQueue), value-returning ones synchronously (onBleQueueSync).
    //
    // onBleQueueSync never deadlocks with the JS thread: nothing on this queue waits for JS or for
    // the main thread. Nitro invokes void JS callbacks from native threads asynchronously
    // (AsyncJSCallback.callAndForget -> Dispatcher.runAsync), and this queue never calls main.sync.
    private let bleQueue = DispatchQueue(label: "co.zyke.ble.nitro.manager")
    private let bleQueueKey = DispatchSpecificKey<Void>()
    private let lazyInitEnabled: Bool
    private var isCentralManagerInitialized = false
    
    // MARK: - Restore State Properties
    // Per manager, read and written on bleQueue. Each manager has its own CoreBluetooth restore
    // identifier, so its restored peripherals go only to its own callback.
    internal var restoreStateCallback: (([BLEDevice]) -> Void)?
    private var requestedRestoreIdentifier: String?
    // The identifier the CBCentralManager was created with. Fixed once setup runs; the
    // willRestoreState guard uses it, so a later write cannot make the two disagree.
    private var activeRestoreIdentifier: String?

    // MARK: - Public Properties (from spec)
    // Read and written on bleQueue. A write only takes effect before the central manager is set
    // up (lazy init); CoreBluetooth cannot change the identifier afterwards.
    public var restoreStateIdentifier: String? {
        get { return onBleQueueSync { isCentralManagerInitialized ? activeRestoreIdentifier : requestedRestoreIdentifier } }
        set {
            onBleQueueSync {
                if isCentralManagerInitialized {
                    print("[BleNitro] Warning: restoreStateIdentifier was changed after the central manager was set up. The change is ignored.")
                    return
                }
                requestedRestoreIdentifier = newValue
            }
        }
    }

    // MARK: - Initialization
    public init(restoreStateIdentifier: String? = nil, restoreStateCallback: (([BLEDevice]) -> Void)? = nil) {
        self.requestedRestoreIdentifier = restoreStateIdentifier
        self.restoreStateCallback = restoreStateCallback
        self.lazyInitEnabled = Bundle.main.object(forInfoDictionaryKey: "BLENitroLazyInit") as? Bool ?? false
        super.init()
        bleQueue.setSpecific(key: bleQueueKey, value: ())
        if lazyInitEnabled && restoreStateIdentifier != nil {
            print("[BleNitro] Warning: lazyInit is enabled with restoreStateIdentifier. State restoration will be delayed until first BLE API call.")
        }
        if !lazyInitEnabled {
            ensureCentralManager()
        }
    }

    private var isOnBleQueue: Bool {
        return DispatchQueue.getSpecific(key: bleQueueKey) != nil
    }

    // Runs work on bleQueue: inline when already there (a delegate callback, a replayed connect),
    // otherwise asynchronously. Calls from one thread keep their order. For entry points that settle
    // through callbacks, so running later changes nothing for the caller.
    private func onBleQueue(_ work: @escaping () -> Void) {
        if isOnBleQueue {
            work()
        } else {
            bleQueue.async(execute: work)
        }
    }

    // Runs work on bleQueue and returns its result: inline when already there, otherwise sync.
    private func onBleQueueSync<T>(_ work: () -> T) -> T {
        if isOnBleQueue {
            return work()
        }
        return bleQueue.sync(execute: work)
    }
    
    private func setupCentralManager() {
        centralManagerDelegate = BleCentralManagerDelegate(manager: self)

        // Create options dictionary for central manager with restore identifier if set
        var options: [String: Any] = [:]
        // Opt-in: when the key is absent, CoreBluetooth keeps its default (alert shown).
        if let showPowerAlert = Bundle.main.object(forInfoDictionaryKey: "BLENitroShowPowerAlert") as? Bool {
            options[CBCentralManagerOptionShowPowerAlertKey] = showPowerAlert
        }
        activeRestoreIdentifier = requestedRestoreIdentifier
        print("Restore Identifier: \(String(describing: activeRestoreIdentifier))")
        if let identifier = activeRestoreIdentifier {
            options[CBCentralManagerOptionRestoreIdentifierKey] = identifier
        }

        centralManager = CBCentralManager(delegate: centralManagerDelegate, queue: bleQueue, options: options.isEmpty ? nil : options)
        isCentralManagerInitialized = true
    }

    // MARK: - Thread-Safe Lazy Initialization
    // The check and the setup run on bleQueue, so two first calls cannot both create a manager.
    private func ensureCentralManager() {
        onBleQueueSync {
            guard !isCentralManagerInitialized else { return }
            setupCentralManager()
        }
    }


    // MARK: - Trigger iOS Lazy Initialization
    public func iosLazyInit() throws {
        ensureCentralManager()
    }

    // MARK: - State Management
    public func state() throws -> BLEState {
        ensureCentralManager()
        return onBleQueueSync { mapCBManagerStateToBLEState(centralManager.state) }
    }
    
    public func requestBluetoothEnable(callback: @escaping (Bool, BLENativeError?) -> Void) throws {
        // iOS doesn't allow programmatic Bluetooth enabling
        // We can only check the current state
        callback(false, libraryError(BleNitroLibraryErrorCode.operationNotSupported, "Not supported on iOS"))
    }
    
    public func subscribeToStateChange(
        stateCallback: @escaping (BLEState) -> Void
    ) throws -> OperationResult {
        ensureCentralManager()
        onBleQueueSync { self.stateChangeCallback = stateCallback }
        return OperationResult(success: true, error: nil)
    }

    public func unsubscribeFromStateChange() throws -> OperationResult {
        onBleQueueSync { self.stateChangeCallback = nil }
        return OperationResult(success: true, error: nil)
    }
    
    // MARK: - Restore State Management
    public func setRestoreStateCallback(callback: @escaping ([BLEDevice]) -> Void) throws {
        // Per manager: willRestoreState reads it on bleQueue.
        onBleQueueSync { self.restoreStateCallback = callback }
    }
    
    // MARK: - Scanning Operations
    public func startScan(filter: ScanFilter, callback: @escaping (Variant_NullType_BLEDevice?, BLENativeError?) -> Void) throws {
        ensureCentralManager()
        onBleQueue { [self] in startScanOnQueue(filter: filter, callback: callback) }
    }

    private func startScanOnQueue(filter: ScanFilter, callback: @escaping (Variant_NullType_BLEDevice?, BLENativeError?) -> Void) {
        guard centralManager.state == .poweredOn else {
            // Reported through the callback rather than thrown, so JS receives a
            // structured error like every other scan failure.
            if centralManager.state == .unauthorized {
                callback(nil, libraryError(BleNitroLibraryErrorCode.permissionDenied, "Bluetooth permission denied"))
            } else {
                callback(nil, libraryError(BleNitroLibraryErrorCode.bluetoothUnavailable, "Bluetooth is not powered on"))
            }
            return
        }

        func scanCallbackWrapper(device: BLEDevice) {
            callback(.second(device), nil)
        }
        self.scanCallback = scanCallbackWrapper
        self.currentScanFilter = filter
        self.isCurrentlyScanning = true
        
        // Convert service UUIDs to CBUUIDs
        let serviceUUIDs = filter.serviceUUIDs.isEmpty ? nil : filter.serviceUUIDs.compactMap { CBUUID(string: $0) }
        
        // Configure scan options
        var options: [String: Any] = [:]
        if filter.allowDuplicates {
            options[CBCentralManagerScanOptionAllowDuplicatesKey] = true
        }
        
        centralManager.scanForPeripherals(withServices: serviceUUIDs, options: options)
    }
    
    public func stopScan() throws -> Bool {
        ensureCentralManager()
        return onBleQueueSync {
            centralManager.stopScan()
            isCurrentlyScanning = false
            scanCallback = nil
            currentScanFilter = nil
            // Keep discovered peripherals for potential connections
            return true
        }
    }
    
    public func isScanning() throws -> Bool {
        return onBleQueueSync { isCurrentlyScanning }
    }
    
    // MARK: - Device Discovery
    public func getConnectedDevices(services: [String]) throws -> [BLEDevice] {
        ensureCentralManager()
        return onBleQueueSync { getConnectedDevicesOnQueue(services: services) }
    }

    private func getConnectedDevicesOnQueue(services: [String]) -> [BLEDevice] {
        var connectedDevices: [BLEDevice] = []
        
        // First check our tracked connected peripherals
        for (deviceId, peripheral) in connectedPeripherals {
            let device = BLEDevice(
                id: deviceId,
                name: peripheral.name ?? "Unknown Device",
                rssi: 0, // RSSI not available for connected devices without explicit read
                manufacturerData: ManufacturerData(companyIdentifiers: []), // Not available for connected devices
                serviceData: ServiceData(services: []), // Not available for connected devices
                serviceUUIDs: peripheral.services?.map { $0.uuid.uuidString } ?? [],
                isConnectable: true, // Already connected, so it was connectable
                isConnected: true
            )
            connectedDevices.append(device)
        }
        
        // Check previously discovered peripherals to see if any are still connected
        for (deviceId, peripheral) in discoveredPeripherals {
            // Skip if we already know it's connected
            if connectedPeripherals.keys.contains(deviceId) {
                continue
            }
            
            // Check if this peripheral is actually connected by checking its state
            if peripheral.state == .connected {
                let device = BLEDevice(
                    id: deviceId,
                    name: peripheral.name ?? "Unknown Device",
                    rssi: 0,
                    manufacturerData: ManufacturerData(companyIdentifiers: []),
                    serviceData: ServiceData(services: []),
                    serviceUUIDs: peripheral.services?.map { $0.uuid.uuidString } ?? [],
                    isConnectable: true,
                    isConnected: true
                )
                connectedDevices.append(device)

                // Add to our tracking dictionary
                connectedPeripherals[deviceId] = peripheral
            }
        }
        
        // Query system connected peripherals with specified services
        let withServices: [CBUUID] = services.compactMap { CBUUID(string: $0) }
        
        for service in withServices {
            let peripherals = centralManager.retrieveConnectedPeripherals(withServices: [service])
            for peripheral in peripherals {
                let deviceId = peripheral.identifier.uuidString
                
                // Only add if we don't already have it in our list
                if !connectedPeripherals.keys.contains(deviceId) {
                    let device = BLEDevice(
                        id: deviceId,
                        name: peripheral.name ?? "Unknown Device",
                        rssi: 0,
                        manufacturerData: ManufacturerData(companyIdentifiers: []),
                        serviceData: ServiceData(services: []),
                        serviceUUIDs: peripheral.services?.map { $0.uuid.uuidString } ?? [],
                        isConnectable: true,
                        isConnected: true
                    )
                    connectedDevices.append(device)
                    
                    // Add to our tracking dictionaries for future use
                    discoveredPeripherals[deviceId] = peripheral
                    connectedPeripherals[deviceId] = peripheral
                }
            }
        }
        
        return connectedDevices
    }
    
    // MARK: - Connection Management
    // connect() / disconnect() run on bleQueue like everything else, so a check-then-act such as
    // deferring a connect behind a teardown, or cancelling a pending connect, cannot be split by
    // didConnect / didFailToConnect / didDisconnectPeripheral.

    public func connect(deviceId: String, callback: @escaping (Bool, String, BLENativeError?) -> Void, disconnectCallback: ((String, Bool, BLENativeError?) -> Void)?, autoConnectAndroid: Bool?) throws {
        ensureCentralManager()
        onBleQueue {
            self.startConnect(deviceId: deviceId, callback: callback, disconnectCallback: disconnectCallback)
        }
    }

    // Runs on bleQueue.
    private func startConnect(deviceId: String, callback: @escaping (Bool, String, BLENativeError?) -> Void, disconnectCallback: ((String, Bool, BLENativeError?) -> Void)?) {
        // Find peripheral by identifier
        guard let peripheral = findPeripheral(by: deviceId) else {
            callback(false, "", libraryError(BleNitroLibraryErrorCode.deviceNotFound, "Peripheral not found"))
            return
        }
        
        // disconnect() is tearing down an established link of this central: connect again once
        // didDisconnectPeripheral has settled that teardown, like Android defers a connect behind a
        // DISCONNECTING client. Joining the old delegate now would let the teardown take this connect.
        if locallyConnectedPeripherals.contains(deviceId) && intentionalDisconnections.contains(deviceId) {
            deferredConnects[deviceId, default: []].append(DeferredConnect(callback: callback, disconnectCallback: disconnectCallback))
            return
        }

        // Already connected by this central (a live session, or restored by state restoration): keep
        // the existing delegate so running subscriptions keep their callbacks, register onDisconnect
        // (keeping the current one when none is passed) and resolve.
        if peripheral.state == .connected && locallyConnectedPeripherals.contains(deviceId) {
            let delegate = peripheralDelegates[deviceId] ?? BlePeripheralDelegate(deviceId: deviceId, manager: self)
            delegate.disconnectEventCallback = disconnectCallback ?? delegate.disconnectEventCallback
            peripheralDelegates[deviceId] = delegate
            peripheral.delegate = delegate
            connectedPeripherals[deviceId] = peripheral
            callback(true, deviceId, nil)
            return
        }

        // Otherwise connect locally and settle through didConnect / didFailToConnect. This covers a
        // peripheral only the system holds connected (a bonded peripheral iOS keeps connected after the
        // app disconnects, a getConnectedDevices() result): Apple requires connect(_:options:) before
        // using it, and it is what makes didDisconnectPeripheral (onDisconnect, disconnect()) reliable.
        // A connect already in flight is joined instead of dropped, so both callers settle together.
        let delegate = peripheralDelegates[deviceId] ?? BlePeripheralDelegate(deviceId: deviceId, manager: self)
        if let pending = delegate.connectionCallback {
            delegate.connectionCallback = { success, id, error in
                pending(success, id, error)
                callback(success, id, error)
            }
        } else {
            delegate.connectionCallback = callback
        }
        delegate.disconnectEventCallback = disconnectCallback ?? delegate.disconnectEventCallback
        peripheralDelegates[deviceId] = delegate
        peripheral.delegate = delegate

        // Connect to peripheral
        centralManager.connect(peripheral, options: nil)
    }
    
    public func disconnect(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) throws {
        ensureCentralManager()
        onBleQueue {
            self.startDisconnect(deviceId: deviceId, callback: callback)
        }
    }

    // Runs on bleQueue.
    private func startDisconnect(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) {
        guard let peripheral = connectedPeripherals[deviceId] ?? findPeripheral(by: deviceId) else {
            // An unknown peripheral cannot be connected; same code as Android.
            callback(false, libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Device not connected"))
            return
        }

        // A connect request state restoration handed back still pending can only be cancelled once
        // the central is powered on: before that CoreBluetooth ignores cancelPeripheralConnection.
        // willRestoreState runs before centralManagerDidUpdateState, so a disconnect() from
        // onRestoredState, or one cancelling a connect() that is taking the request over, can get
        // here first. Fail retryably and change nothing (the record, a pending connect's callback)
        // instead of reporting a cancel that did not happen. JS keeps its records on this error, so a
        // retry reaches native again, and the branches below then cancel the request.
        if restoredPendingConnects.contains(deviceId) && centralManager.state != .poweredOn {
            callback(false, libraryError(BleNitroLibraryErrorCode.bluetoothUnavailable, "Bluetooth is not powered on"))
            return
        }

        // connect() calls waiting for a teardown are cancelled by this disconnect().
        if let deferred = deferredConnects.removeValue(forKey: deviceId) {
            let cancelled = libraryError(BleNitroLibraryErrorCode.connectionCancelled, "Connection cancelled")
            deferred.forEach { $0.callback(false, "", cancelled) }
        }

        // Cancel a pending connect. Check the pending callback, not peripheral.state: a peripheral the
        // system holds connected reads .connected while this app's local connect is still pending.
        // didConnect / didFailToConnect clear connectionCallback, so non-nil means pending.
        if let delegate = peripheralDelegates[deviceId], let pendingConnect = delegate.connectionCallback {
            // Retire the attempt and settle both calls now, like Android does for a client that is
            // still connecting. CoreBluetooth does not reliably report a cancelled pending connect, so
            // waiting for didDisconnectPeripheral could leave this disconnect() hanging. Removing the
            // delegate means a late event for the attempt fires no onDisconnect for a link that never
            // existed. No intentionalDisconnections entry: if no event comes, a stale entry would mark
            // the next real link loss as intentional.
            delegate.connectionCallback = nil
            peripheralDelegates.removeValue(forKey: deviceId)
            restoredPendingConnects.remove(deviceId)
            centralManager.cancelPeripheralConnection(peripheral)
            pendingConnect(false, "", libraryError(BleNitroLibraryErrorCode.connectionCancelled, "Connection cancelled"))
            callback(true, nil)
            return
        }

        // Cancel a connect request that state restoration handed back still pending, and that no
        // connect() of this process has taken over (that case is the branch above). Settle at once,
        // like a cancelled pending connect: no didDisconnectPeripheral is guaranteed, and no
        // intentionalDisconnections entry for the same reason. The restored delegate carries no
        // callbacks, so removing it drops nothing.
        // The central is powered on here (checked above).
        if restoredPendingConnects.remove(deviceId) != nil {
            peripheralDelegates.removeValue(forKey: deviceId)
            centralManager.cancelPeripheralConnection(peripheral)
            callback(true, nil)
            return
        }

        // Only a link this central made (didConnect or state restoration) produces the
        // didDisconnectPeripheral that settles this call. A peripheral only the system holds connected
        // (a getConnectedDevices() result), or an idle one seen earlier, would leave the callback
        // waiting forever, so report it as not connected, like Android does without a client.
        guard locallyConnectedPeripherals.contains(deviceId) else {
            callback(false, libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Device not connected"))
            return
        }

        // Keep the delegate that didDisconnectPeripheral settles through. A second disconnect() while
        // the first is still in flight settles together with it instead of replacing it.
        let delegate = peripheralDelegates[deviceId] ?? BlePeripheralDelegate(deviceId: deviceId, manager: self)
        peripheralDelegates[deviceId] = delegate
        if let previous = delegate.disconnectionCallback {
            delegate.disconnectionCallback = { success, error in
                previous(success, error)
                callback(success, error)
            }
        } else {
            delegate.disconnectionCallback = callback
        }

        // Mark this as an intentional disconnection
        intentionalDisconnections.insert(deviceId)

        centralManager.cancelPeripheralConnection(peripheral)
    }
    
    public func isConnected(deviceId: String) throws -> Bool {
        return onBleQueueSync {
            if let peripheral = connectedPeripherals[deviceId] {
                return peripheral.state == .connected
            } else {
                return false
            }
        }
    }
    
    public func requestMTU(deviceId: String, mtu: Double) throws -> Double {
        return onBleQueueSync {
            guard let peripheral = connectedPeripherals[deviceId] else {
                return Double(-1)
            }
            return Double(peripheral.maximumWriteValueLength(for: .withoutResponse))
        }
    }

    public func requestConnectionPriority(deviceId: String, androidConnectionPriority: AndroidConnectionPriority) throws -> Bool {
        return false
    }
    
    public func readRSSI(deviceId: String, callback: @escaping (Bool, Double, BLENativeError?) -> Void) throws {
        onBleQueue { [self] in readRSSIOnQueue(deviceId: deviceId, callback: callback) }
    }

    private func readRSSIOnQueue(deviceId: String, callback: @escaping (Bool, Double, BLENativeError?) -> Void) {
        guard let peripheral = connectedPeripherals[deviceId] else {
            callback(false, 0.0, libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Device not connected"))
            return
        }
        
        // Ensure peripheral delegate exists for RSSI response handling
        guard let delegate = peripheralDelegates[deviceId] else {
            callback(false, 0.0, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
            return
        }
        
        // Store callback for when RSSI is read
        delegate.rssiCallback = callback
        
        // Initiate RSSI read
        peripheral.readRSSI()
    }
    
    // MARK: - Service Discovery
    public func discoverServices(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) throws {
        onBleQueue { [self] in discoverServicesOnQueue(deviceId: deviceId, callback: callback) }
    }

    private func discoverServicesOnQueue(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) {
        guard let peripheral = connectedPeripherals[deviceId] else {
            callback(false, libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Peripheral not connected"))
            return
        }

        guard let delegate = peripheralDelegates[deviceId] else {
            callback(false, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Peripheral delegate not found"))
            return
        }

        // If services already discovered, resolve immediately to avoid
        // CoreBluetooth silently skipping the didDiscoverServices callback.
        if delegate.servicesDiscovered, let services = peripheral.services, !services.isEmpty {
            callback(true, nil)
            return
        }

        delegate.serviceDiscoveryCallback = callback
        peripheral.discoverServices(nil)
    }

    public func discoverServicesWithCharacteristics(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) throws {
        onBleQueue { [self] in discoverServicesWithCharacteristicsOnQueue(deviceId: deviceId, callback: callback) }
    }

    private func discoverServicesWithCharacteristicsOnQueue(deviceId: String, callback: @escaping (Bool, BLENativeError?) -> Void) {
        guard let peripheral = connectedPeripherals[deviceId] else {
            callback(false, libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Peripheral not connected"))
            return
        }

        guard let delegate = peripheralDelegates[deviceId] else {
            callback(false, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Peripheral delegate not found"))
            return
        }

        // If services and all characteristics are already discovered, resolve immediately.
        if delegate.servicesDiscovered,
           let services = peripheral.services, !services.isEmpty,
           services.allSatisfy({ $0.characteristics != nil }) {
            callback(true, nil)
            return
        }

        let isFirstCaller = delegate.fullDiscoveryCallbacks.isEmpty
        delegate.fullDiscoveryCallbacks.append(callback)
        // Only trigger discovery if this is the first caller; subsequent
        // callers piggyback on the in-flight discovery via the callback array.
        if isFirstCaller {
            peripheral.discoverServices(nil)
        }
    }
    
    public func getServices(deviceId: String) throws -> [String] {
        return onBleQueueSync {
            guard let peripheral = connectedPeripherals[deviceId] else {
                return []
            }
            return peripheral.services?.map { $0.uuid.uuidString } ?? []
        }
    }
    
    public func getCharacteristics(
        deviceId: String,
        serviceId: String
    ) throws -> [String] {
        return onBleQueueSync {
            guard let peripheral = connectedPeripherals[deviceId] else {
                return []
            }
            
            // Find service using CBUUID comparison
            let serviceUUID = CBUUID(string: serviceId)
            guard let service = peripheral.services?.first(where: { $0.uuid == serviceUUID }) else {
                return []
            }
            
            return service.characteristics?.map { $0.uuid.uuidString } ?? []
        }
    }
    
    // MARK: - Characteristic Operations
    public func readCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: @escaping (Bool, ArrayBuffer, BLENativeError?) -> Void
    ) throws {
        onBleQueue { [self] in
            readCharacteristicOnQueue(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId, callback: callback)
        }
    }

    private func readCharacteristicOnQueue(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: @escaping (Bool, ArrayBuffer, BLENativeError?) -> Void
    ) {
        guard let characteristic = findCharacteristic(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId) else {
            do {
                let emptyData = Data(capacity: 0)
                let emptyBuffer = try ArrayBuffer.copy(data: emptyData)
                callback(false, emptyBuffer, characteristicLookupError(deviceId: deviceId, serviceId: serviceId))
            } catch {
                let emptyBuffer = try! ArrayBuffer.copy(data: Data())
                callback(false, emptyBuffer, characteristicLookupError(deviceId: deviceId, serviceId: serviceId))
            }
            return
        }
        
        // Ensure peripheral delegate exists
        guard let delegate = peripheralDelegates[deviceId] else {
            do {
                let emptyData = Data(capacity: 0)
                let emptyBuffer = try ArrayBuffer.copy(data: emptyData)
                callback(false, emptyBuffer, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
            } catch {
                let emptyBuffer = try! ArrayBuffer.copy(data: Data())
                callback(false, emptyBuffer, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
            }
            return
        }
        
        // Store callback in delegate using CBUUID for reliable matching
        delegate.readCallbacks[characteristic.uuid] = callback
        
        // Read characteristic value - the delegate will handle the response
        characteristic.service?.peripheral?.readValue(for: characteristic)
    }
    
    public func writeCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        data: ArrayBuffer,
        withResponse: Bool,
        callback: @escaping (Bool, ArrayBuffer, BLENativeError?) -> Void
    ) throws {
        // Copy the bytes on the calling thread: an ArrayBuffer from JS is not owned by native code
        // and must not be read later or on another thread.
        let writeData = data.toData(copyIfNeeded: true)
        onBleQueue { [self] in
            writeCharacteristicOnQueue(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId, writeData: writeData, withResponse: withResponse, callback: callback)
        }
    }

    private func writeCharacteristicOnQueue(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        writeData: Data,
        withResponse: Bool,
        callback: @escaping (Bool, ArrayBuffer, BLENativeError?) -> Void
    ) {
        guard let characteristic = findCharacteristic(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId) else {
            let emptyBuffer = try! ArrayBuffer.copy(data: Data())
            callback(false, emptyBuffer, characteristicLookupError(deviceId: deviceId, serviceId: serviceId))
            return
        }
        
        let writeType: CBCharacteristicWriteType = withResponse ? .withResponse : .withoutResponse
        
        if withResponse {
            // Ensure peripheral delegate exists for response handling
            guard let delegate = peripheralDelegates[deviceId] else {
                let emptyBuffer = try! ArrayBuffer.copy(data: Data())
                callback(false, emptyBuffer, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
                return
            }
            delegate.writeCallbacks[characteristic.uuid] = callback
            // Store written data for comparison
            delegate.writtenData[characteristic.uuid] = writeData
        }
        
        characteristic.service?.peripheral?.writeValue(writeData, for: characteristic, type: writeType)
        
        if !withResponse {
            let emptyBuffer = try! ArrayBuffer.copy(data: Data())
            callback(true, emptyBuffer, nil)
        }
    }
    
    public func subscribeToCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        updateCallback: @escaping (String, ArrayBuffer) -> Void,
        completionCallback: @escaping (Bool, BLENativeError?) -> Void
    ) throws {
        onBleQueue { [self] in
            subscribeToCharacteristicOnQueue(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId, updateCallback: updateCallback, completionCallback: completionCallback)
        }
    }

    private func subscribeToCharacteristicOnQueue(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        updateCallback: @escaping (String, ArrayBuffer) -> Void,
        completionCallback: @escaping (Bool, BLENativeError?) -> Void
    ) {
        guard let characteristic = findCharacteristic(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId) else {
            completionCallback(false, characteristicLookupError(deviceId: deviceId, serviceId: serviceId))
            return
        }

        // Ensure peripheral delegate exists
        guard let delegate = peripheralDelegates[deviceId] else {
            completionCallback(false, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
            return
        }

        delegate.notificationCallbacks[characteristic.uuid] = updateCallback
        delegate.subscriptionCallbacks[characteristic.uuid] = completionCallback

        characteristic.service?.peripheral?.setNotifyValue(true, for: characteristic)
    }

    public func unsubscribeFromCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: @escaping (Bool, BLENativeError?) -> Void
    ) throws {
        onBleQueue { [self] in
            unsubscribeFromCharacteristicOnQueue(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId, callback: callback)
        }
    }

    private func unsubscribeFromCharacteristicOnQueue(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: @escaping (Bool, BLENativeError?) -> Void
    ) {
        guard let characteristic = findCharacteristic(deviceId: deviceId, serviceId: serviceId, characteristicId: characteristicId) else {
            callback(false, characteristicLookupError(deviceId: deviceId, serviceId: serviceId))
            return
        }
        
        // Ensure peripheral delegate exists
        guard let delegate = peripheralDelegates[deviceId] else {
            callback(false, libraryError(BleNitroLibraryErrorCode.connectionStateNotFound, "Device not properly connected or delegate not found"))
            return
        }
        
        delegate.notificationCallbacks.removeValue(forKey: characteristic.uuid)
        delegate.unsubscriptionCallbacks[characteristic.uuid] = callback
        
        characteristic.service?.peripheral?.setNotifyValue(false, for: characteristic)
    }

    // `throws` is required by the Nitro-generated HybridNativeBleNitroSpec protocol
    // for all synchronous methods, even though this implementation never throws.
    public func isSubscribedToCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String
    ) throws -> Bool {
        return onBleQueueSync {
            guard let characteristic = findCharacteristic(
                deviceId: deviceId,
                serviceId: serviceId,
                characteristicId: characteristicId
            ) else {
                return false
            }
            return characteristic.isNotifying
        }
    }

    // MARK: - Helper Methods
    private func findPeripheral(by deviceId: String) -> CBPeripheral? {
        ensureCentralManager()
        // Check connected peripherals first
        if let peripheral = connectedPeripherals[deviceId] {
            return peripheral
        }
        
        // Check discovered peripherals
        if let peripheral = discoveredPeripherals[deviceId] {
            return peripheral
        }
        
        // Try to retrieve by UUID as fallback
        guard let uuid = UUID(uuidString: deviceId) else { return nil }
        return centralManager.retrievePeripherals(withIdentifiers: [uuid]).first
    }
    
    private func findCharacteristic(deviceId: String, serviceId: String, characteristicId: String) -> CBCharacteristic? {
        guard let peripheral = connectedPeripherals[deviceId] else {
            return nil
        }
        
        let serviceUUID = CBUUID(string: serviceId)
        let characteristicUUID = CBUUID(string: characteristicId)
        
        guard let service = peripheral.services?.first(where: { $0.uuid == serviceUUID }),
              let characteristic = service.characteristics?.first(where: { $0.uuid == characteristicUUID }) else {
            return nil
        }
        
        
        return characteristic
    }

    /// Explains why findCharacteristic returned nil. Checks run in the same order
    /// as on Android (device → service → characteristic) so both platforms report
    /// the same library code for the same situation.
    private func characteristicLookupError(deviceId: String, serviceId: String) -> BLENativeError {
        guard let peripheral = connectedPeripherals[deviceId] else {
            return libraryError(BleNitroLibraryErrorCode.deviceNotConnected, "Device not connected")
        }
        let serviceUUID = CBUUID(string: serviceId)
        guard peripheral.services?.contains(where: { $0.uuid == serviceUUID }) == true else {
            return libraryError(BleNitroLibraryErrorCode.serviceNotFound, "Service not found")
        }
        return libraryError(BleNitroLibraryErrorCode.characteristicNotFound, "Characteristic not found")
    }
    
    internal func mapCBManagerStateToBLEState(_ state: CBManagerState) -> BLEState {
        switch state {
        case .unknown:
            return .unknown
        case .resetting:
            return .resetting
        case .unsupported:
            return .unsupported
        case .unauthorized:
            return .unauthorized
        case .poweredOff:
            return .poweredoff
        case .poweredOn:
            return .poweredon
        @unknown default:
            return .unknown
        }
    }

    // MARK: - Helper Methods
    
    internal func handleStateChange(_ state: BLEState) {
        stateChangeCallback?(state)
    }
    
    internal func handleStateRestoration(_ dict: [String: Any]) {
        // Restore connected peripherals
        if let peripherals = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral] {
            var restoredDevices: [BLEDevice] = []
            
            for peripheral in peripherals {
                let deviceId = peripheral.identifier.uuidString
                
                // Add to our tracking dictionaries
                discoveredPeripherals[deviceId] = peripheral
                if peripheral.state == .connected {
                    connectedPeripherals[deviceId] = peripheral
                    locallyConnectedPeripherals.insert(deviceId)
                } else if peripheral.state == .connecting {
                    // A connect request the system kept across the relaunch. Not connected yet, so
                    // it stays out of connectedPeripherals; disconnect() can still cancel it.
                    restoredPendingConnects.insert(deviceId)
                }
                
                // Create BLE device for the callback
                let device = BLEDevice(
                    id: deviceId,
                    name: peripheral.name ?? "Restored Device",
                    rssi: 0, // RSSI not available for restored peripherals
                    manufacturerData: ManufacturerData(companyIdentifiers: []),
                    serviceData: ServiceData(services: []),
                    serviceUUIDs: peripheral.services?.map { $0.uuid.uuidString } ?? [],
                    isConnectable: true,
                    isConnected: peripheral.state == .connected
                )
                restoredDevices.append(device)
                
                // Set up delegate for restored peripheral
                let delegate = BlePeripheralDelegate(deviceId: deviceId, manager: self)
                peripheralDelegates[deviceId] = delegate
                peripheral.delegate = delegate
            }
            
            restoreStateCallback?(restoredDevices)
        }
        
        // Restore scanning state if it was active
        if let scanServiceUUIDs = dict[CBCentralManagerRestoredStateScanServicesKey] as? [CBUUID] {
            // The system was scanning when the app was terminated
            // We can choose to resume scanning or let the app decide
            isCurrentlyScanning = true
            
            // Note: We don't automatically resume scanning here to give the app control
            // The app can check isScanning() and decide whether to resume or stop
        }
        
        // Restore scan options if available
        if let scanOptions = dict[CBCentralManagerRestoredStateScanOptionsKey] as? [String: Any] {
            // Store scan options for potential resume
            // This information can be used if the app decides to resume scanning
        }
    }
    
    // Called from willRestoreState, on bleQueue.
    internal var shouldHandleStateRestoration: Bool {
        return activeRestoreIdentifier != nil && restoreStateCallback != nil
    }

    internal func handleDeviceDiscovered(
        _ peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi: NSNumber
    ) {
        // Apply RSSI filter if specified
        if let filter = currentScanFilter, rssi.doubleValue < filter.rssiThreshold {
            return
        }
        
        // Store discovered peripheral for future connections
        let deviceId = peripheral.identifier.uuidString
        discoveredPeripherals[deviceId] = peripheral
        
        // Create BLE device
        let device = createBLEDevice(
            peripheral: peripheral,
            advertisementData: advertisementData,
            rssi: rssi.doubleValue
        )
        
        scanCallback?(device)
    }
    
    internal func handleDeviceConnected(_ peripheral: CBPeripheral) {
        let deviceId = peripheral.identifier.uuidString
        connectedPeripherals[deviceId] = peripheral
        locallyConnectedPeripherals.insert(deviceId)
        // A restored pending connect that completes is a link like any other from here on.
        restoredPendingConnects.remove(deviceId)

        if let delegate = peripheralDelegates[deviceId] {
            delegate.connectionCallback?(true, deviceId, nil)
            delegate.connectionCallback = nil
        }
    }
    
    internal func handleDeviceConnectionFailed(_ peripheral: CBPeripheral, error: Error?) {
        let deviceId = peripheral.identifier.uuidString
        let bleError = error.map { nativeError(from: $0) }
            ?? libraryError(BleNitroLibraryErrorCode.unknown, "Connection failed")
        restoredPendingConnects.remove(deviceId)
        
        if let delegate = peripheralDelegates[deviceId] {
            delegate.connectionCallback?(false, "", bleError)
            delegate.connectionCallback = nil
        }
        
        peripheralDelegates.removeValue(forKey: deviceId)
    }
    
    internal func handleDeviceDisconnected(_ peripheral: CBPeripheral, error: Error?) {
        let deviceId = peripheral.identifier.uuidString
        // A connect is pending and this central holds no established link to lose: the event is a
        // late echo of a pending connect that disconnect() cancelled, and a retry connect() is already
        // waiting. Leave its delegate alone so the retry still settles through didConnect /
        // didFailToConnect. (A connect() during the teardown of an established link is deferred
        // instead, so it never sits on this delegate.)
        if peripheralDelegates[deviceId]?.connectionCallback != nil && !locallyConnectedPeripherals.contains(deviceId) {
            return
        }
        connectedPeripherals.removeValue(forKey: deviceId)
        locallyConnectedPeripherals.remove(deviceId)
        restoredPendingConnects.remove(deviceId)

        // Determine if this was an intentional or interrupted disconnection
        let wasIntentional = intentionalDisconnections.contains(deviceId)
        let interrupted = !wasIntentional
        intentionalDisconnections.remove(deviceId)
        
        if let delegate = peripheralDelegates[deviceId] {
            let bleError = error.map { nativeError(from: $0) }

            // Handle the disconnect() method callback (for intentional disconnections)
            if let callback = delegate.disconnectionCallback {
                callback(error == nil, bleError)
                delegate.disconnectionCallback = nil
            }
            
            // Handle the disconnect event callback (for both intentional and interrupted)
            if let disconnectEventCallback = delegate.disconnectEventCallback {
                disconnectEventCallback(deviceId, interrupted, bleError)
            }
        }
        
        peripheralDelegates.removeValue(forKey: deviceId)

        // The teardown is settled: run the connect() calls that waited for it, on a fresh delegate.
        if let deferred = deferredConnects.removeValue(forKey: deviceId) {
            for pending in deferred {
                startConnect(deviceId: deviceId, callback: pending.callback, disconnectCallback: pending.disconnectCallback)
            }
        }
    }
    
    private func createBLEDevice(
        peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi: Double
    ) -> BLEDevice {
        let deviceId = peripheral.identifier.uuidString
        let deviceName = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name ?? "Unknown"
        
        // Extract service UUIDs
        let serviceUUIDs = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID])?.map { $0.uuidString } ?? []
        
        // Extract manufacturer data
        let manufacturerData = extractManufacturerData(from: advertisementData)

        // Extract service data
        let serviceData = extractServiceData(from: advertisementData)

        // Check if connectable
        let isConnectable = (advertisementData[CBAdvertisementDataIsConnectable] as? Bool) ?? true

        return BLEDevice(
            id: deviceId,
            name: deviceName,
            rssi: rssi,
            manufacturerData: manufacturerData,
            serviceData: serviceData,
            serviceUUIDs: serviceUUIDs,
            isConnectable: isConnectable,
            isConnected: peripheral.state == .connected
        )
    }

    private func extractServiceData(from advertisementData: [String: Any]) -> ServiceData {
        guard let serviceDataRaw = advertisementData[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] else {
            return ServiceData(services: [])
        }

        let entries: [ServiceDataEntry] = serviceDataRaw.map { (uuid, data) in
            let arrayBuffer = (try? ArrayBuffer.copy(data: data)) ?? (try! ArrayBuffer.copy(data: Data()))
            return ServiceDataEntry(uuid: uuid.uuidString, data: arrayBuffer)
        }

        return ServiceData(services: entries)
    }
    
    private func extractManufacturerData(from advertisementData: [String: Any]) -> ManufacturerData {
        guard let manufacturerDataRaw = advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data else {
            return ManufacturerData(companyIdentifiers: [])
        }
        
        // Parse manufacturer data (first 2 bytes are company identifier)
        guard manufacturerDataRaw.count >= 2 else {
            return ManufacturerData(companyIdentifiers: [])
        }
        
        let companyId = manufacturerDataRaw.prefix(2).withUnsafeBytes { $0.load(as: UInt16.self) }
        let dataBytes = Data(manufacturerDataRaw.dropFirst(2))
        
        do {
            let capacityData = Data(capacity: dataBytes.count)
            let finalData = capacityData + dataBytes
            let arrayBuffer = try ArrayBuffer.copy(data: finalData)
            
            let entry = ManufacturerDataEntry(
                id: String(companyId),
                data: arrayBuffer
            )
            
            return ManufacturerData(companyIdentifiers: [entry])
        } catch {
            let emptyBuffer = try! ArrayBuffer.copy(data: Data())
            let entry = ManufacturerDataEntry(
                id: String(companyId),
                data: emptyBuffer
            )
            return ManufacturerData(companyIdentifiers: [entry])
        }
    }

    public func openSettings() throws -> Promise<Void> {
        return Promise.async {
            if let url = URL(string: UIApplication.openSettingsURLString) {
                // Ask the system to open that URL.
                await UIApplication.shared.open(url)
            }
        }
    }
}

// MARK: - CBCentralManagerDelegate Implementation
class BleCentralManagerDelegate: NSObject, CBCentralManagerDelegate {
    weak var manager: BleNitroBleManager?
    
    init(manager: BleNitroBleManager) {
        self.manager = manager
        super.init()
    }
    
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard let manager = manager else { return }
        let bleState = manager.mapCBManagerStateToBLEState(central.state)
        manager.handleStateChange(bleState)
    }
    
    func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        manager?.handleDeviceDiscovered(peripheral, advertisementData: advertisementData, rssi: RSSI)
    }
    
    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        manager?.handleDeviceConnected(peripheral)
    }
    
    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        manager?.handleDeviceConnectionFailed(peripheral, error: error)
    }
    
    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        manager?.handleDeviceDisconnected(peripheral, error: error)
    }
    
    func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        // Only handle state restoration if restoreStateIdentifier is set and a callback is registered
        guard let manager = manager, manager.shouldHandleStateRestoration else {
            return
        }
        manager.handleStateRestoration(dict)
    }
}
