package com.margelo.nitro.co.zyke.ble

import android.Manifest
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.margelo.nitro.core.*
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Domain strings for BLENativeError.domain. */
object BleErrorDomain {
    /** Raw status from BluetoothGattCallback.onConnectionStateChange. */
    const val GATT_CONNECTION = "android.bluetoothGatt.connection"
    /** Raw status from an ATT-operation callback (read/write/discover/RSSI/descriptor). */
    const val GATT_OPERATION = "android.bluetoothGatt.operation"
    /** Raw errorCode from ScanCallback.onScanFailed. */
    const val SCAN = "android.bluetoothLe.scan"
    /**
     * Failure detected by the library itself; see BleNitroLibraryErrorCode.
     * Must match BLE_NITRO_LIBRARY_DOMAIN in src/errors.ts and the iOS BleErrorDomain.library.
     */
    const val LIBRARY = "bleNitro.library"
}

/** Builds a BLENativeError from a library error code enum. */
private fun libraryError(code: BleNitroLibraryErrorCode, message: String) =
    BLENativeError(BleErrorDomain.LIBRARY, code.value.toDouble(), message, code)

private fun gattConnectionError(status: Int, message: String) =
    BLENativeError(BleErrorDomain.GATT_CONNECTION, status.toDouble(), message, null)

private fun gattOperationError(status: Int, message: String) =
    BLENativeError(BleErrorDomain.GATT_OPERATION, status.toDouble(), message, null)

private fun scanError(errorCode: Int, message: String) =
    BLENativeError(BleErrorDomain.SCAN, errorCode.toDouble(), message, null)

/**
 * Android implementation of the BLE Nitro Module
 * This class provides the actual BLE functionality for Android devices
 */
class BleNitroBleManager : HybridNativeBleNitroSpec() {

    // iOS-specific property (not used on Android)
    override var restoreStateIdentifier: String? = null

    private var bluetoothAdapter: BluetoothAdapter? = null
    private var stateCallback: ((state: BLEState) -> Unit)? = null
    private var bluetoothStateReceiver: BroadcastReceiver? = null
    private var restoreStateCallback: ((devices: List<BLEDevice>) -> Unit)? = null
    
    // BLE Scanning
    private var bleScanner: BluetoothLeScanner? = null
    private var isCurrentlyScanning = false
    private var scanCallback: ScanCallback? = null
    private var deviceFoundCallback: ((device: Variant_NullType_BLEDevice?, error: BLENativeError?) -> Unit)? = null
    private val discoveredDevicesInCurrentScan = mutableSetOf<String>()
    
    // Device connections
    private val connectedDevices = ConcurrentHashMap<String, BluetoothGatt>()
    private val deviceCallbacks = ConcurrentHashMap<String, DeviceCallbacks>()

    // Lifecycle of this app's GATT client per device. connect(), disconnect() and the connection-state
    // callback read and change it only under connectionLock, so a connect() can never miss a
    // transition and open a second client. isConnected() reads the adapter-wide link state instead,
    // which is "connected" while our own client is still connecting if the system or another app
    // holds the link. Never invoke a user callback while holding connectionLock.
    private enum class GattPhase { CONNECTING, READY, DISCONNECTING }
    private class GattClient(val gatt: BluetoothGatt, var phase: GattPhase)
    private class DeferredConnect(
        val callback: (success: Boolean, deviceId: String, error: BLENativeError?) -> Unit,
        val disconnectCallback: ((deviceId: String, interrupted: Boolean, error: BLENativeError?) -> Unit)?,
        val autoConnectAndroid: Boolean?
    )
    private val connectionLock = Any()
    private val gattClients = HashMap<String, GattClient>()
    private var adapterOffReceiver: BroadcastReceiver? = null
    // connect() calls that arrived while the client was disconnecting; they run after teardown.
    private val deferredConnects = HashMap<String, MutableList<DeferredConnect>>()
    // Deferred connects whose teardown has finished but which have not been replayed yet. Kept
    // visible so a disconnect() in that window still cancels them, and so a connect() in that window
    // joins them instead of opening a client of its own.
    private val replayingConnects = HashMap<String, List<DeferredConnect>>()
    // If STATE_DISCONNECTED never arrives after disconnect(), tear down anyway after this long, so a
    // deferred reconnect cannot wait forever.
    private val teardownTimeoutMs = 3000L
    private val teardownHandler = android.os.Handler(android.os.Looper.getMainLooper())

    // Read callback storage for proper response handling (key: deviceId:characteristicId)
    private val readCallbacks = ConcurrentHashMap<String, (Boolean, ArrayBuffer, BLENativeError?) -> Unit>()

    // Write callback storage for proper response handling (key: deviceId:characteristicId)
    private val writeCallbacks = ConcurrentHashMap<String, (Boolean, ArrayBuffer, BLENativeError?) -> Unit>()

    // RSSI callback storage (key: deviceId)
    private val rssiCallbacks = ConcurrentHashMap<String, (Boolean, Double, BLENativeError?) -> Unit>()

    // GATT operation queue for sequential descriptor writes (Android BLE requirement)
    private val gattOperationQueue = java.util.concurrent.LinkedBlockingQueue<GattOperation>()
    private val gattOperationLock = Any()
    // The descriptor write in flight; the queue is busy exactly while it is set (guarded by
    // gattOperationLock). Whoever clears it under the lock owns that write's outcome: its completion
    // from the exact GATT client, a failed start, or retirement of that client. Only that owner
    // invokes the operation's callback, outside the lock.
    private var activeDescriptorWrite: GattOperation.WriteDescriptor? = null

    // Android permits only one outstanding ATT operation per GATT connection.
    // Defer service discovery while an MTU request is in flight so the two
    // procedures cannot overlap when JS calls them back-to-back.
    // All three maps below are guarded by mtuGateLock, so plain HashMaps suffice.
    private val mtuInFlight = HashMap<String, Boolean>()
    private val pendingDiscovery = HashMap<String, () -> Unit>()
    private val mtuFallbackRunnables = HashMap<String, Runnable>()
    private val mtuHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val mtuGateLock = Any()
    private val mtuSettleFallbackMs = 1000L
    
    // Helper class to store device callbacks
    private data class DeviceCallbacks(
        var connectCallback: ((success: Boolean, deviceId: String, error: BLENativeError?) -> Unit)? = null,
        var disconnectCallback: ((deviceId: String, interrupted: Boolean, error: BLENativeError?) -> Unit)? = null,
        var serviceDiscoveryCallback: ((success: Boolean, error: BLENativeError?) -> Unit)? = null,
        // Key: "serviceId:characteristicId" for correct scoping when the same
        // characteristic UUID exists under multiple services.
        var characteristicSubscriptions: MutableMap<String, (characteristicId: String, data: ArrayBuffer) -> Unit> = ConcurrentHashMap()
    )

    // Sealed class for GATT operations that need to be queued
    private sealed class GattOperation {
        data class WriteDescriptor(
            val gatt: BluetoothGatt,
            val descriptor: BluetoothGattDescriptor,
            val value: ByteArray,
            val deviceId: String,
            val callback: (Boolean, BLENativeError?) -> Unit
        ) : GattOperation()
    }
    
    init {
        // Try to get context from React Native application context
        tryToGetContextFromReactNative()
    }
    
    companion object {
        private var appContext: Context? = null
        
        fun setContext(context: Context) {
            appContext = context.applicationContext
        }
        
        fun getContext(): Context? = appContext
    }
    
    private fun tryToGetContextFromReactNative() {
        if (appContext == null) {
            try {
                // Try to get Application context using reflection
                val activityThread = Class.forName("android.app.ActivityThread")
                val currentApplicationMethod = activityThread.getMethod("currentApplication")
                val application = currentApplicationMethod.invoke(null) as? android.app.Application
                
                if (application != null) {
                    setContext(application)
                }
            } catch (e: Exception) {
                // Context will be set by package initialization if reflection fails
            }
        }
    }
    
    private fun initializeBluetoothIfNeeded() {
        if (bluetoothAdapter == null) {
            try {
                val context = appContext ?: return
                val bluetoothManager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
                bluetoothAdapter = bluetoothManager?.adapter
            } catch (e: Exception) {
                // Handle initialization error silently
            }
        }
    }

    private fun hasBluetoothPermissions(): Boolean {
        val context = appContext ?: return false
        
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Android 12+ (API 31+) - check new Bluetooth permissions
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
        } else {
            // Android < 12 - check legacy permissions
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADMIN) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun getMissingPermissions(): List<String> {
        val context = appContext ?: return emptyList()
        val missing = mutableListOf<String>()
        
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Android 12+ permissions
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                missing.add(Manifest.permission.BLUETOOTH_CONNECT)
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
                missing.add(Manifest.permission.BLUETOOTH_SCAN)
            }
        } else {
            // Legacy permissions
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH) != PackageManager.PERMISSION_GRANTED) {
                missing.add(Manifest.permission.BLUETOOTH)
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADMIN) != PackageManager.PERMISSION_GRANTED) {
                missing.add(Manifest.permission.BLUETOOTH_ADMIN)
            }
        }
        
        // Location permissions for BLE scanning
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        
        return missing
    }
    
    private fun bluetoothStateToBlEState(bluetoothState: Int): BLEState {
        return when (bluetoothState) {
            BluetoothAdapter.STATE_OFF -> BLEState.POWEREDOFF
            BluetoothAdapter.STATE_ON -> BLEState.POWEREDON
            BluetoothAdapter.STATE_TURNING_ON -> BLEState.RESETTING
            BluetoothAdapter.STATE_TURNING_OFF -> BLEState.RESETTING
            else -> BLEState.UNKNOWN
        }
    }
    
    private fun createBluetoothStateReceiver(): BroadcastReceiver {
        return object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action == BluetoothAdapter.ACTION_STATE_CHANGED) {
                    val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
                    val bleState = bluetoothStateToBlEState(state)
                    stateCallback?.invoke(bleState)
                }
            }
        }
    }

    // Android may drop GATT links on adapter-off without delivering STATE_DISCONNECTED.
    private fun registerAdapterOffReceiverLocked() {
        if (adapterOffReceiver != null) return
        val context = appContext ?: return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action != BluetoothAdapter.ACTION_STATE_CHANGED) return
                val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
                // An OFF broadcast can be delivered after Bluetooth is already back on.
                if (state != BluetoothAdapter.STATE_OFF || bluetoothAdapter?.isEnabled == true) return
                val toTearDown = synchronized(connectionLock) {
                    gattClients.map { (id, client) ->
                        val status = if (client.phase == GattPhase.DISCONNECTING) BluetoothGatt.GATT_SUCCESS else BluetoothGatt.GATT_FAILURE
                        client.phase = GattPhase.DISCONNECTING
                        Triple(id, client.gatt, status)
                    }
                }
                toTearDown.forEach { (id, gatt, status) -> finishTeardown(id, gatt, status) }
            }
        }
        try {
            val intentFilter = IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(receiver, intentFilter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                context.registerReceiver(receiver, intentFilter)
            }
            adapterOffReceiver = receiver
        } catch (e: Exception) {
            android.util.Log.w("BleNitro", "Failed to register adapter-off receiver: ${e.message}")
        }
    }

    private fun unregisterAdapterOffReceiverIfIdleLocked() {
        if (gattClients.isNotEmpty()) return
        val receiver = adapterOffReceiver ?: return
        adapterOffReceiver = null
        try {
            appContext?.unregisterReceiver(receiver)
        } catch (e: Exception) {
            android.util.Log.w("BleNitro", "Failed to unregister adapter-off receiver: ${e.message}")
        }
    }
    
    private fun createBLEDeviceFromScanResult(scanResult: ScanResult): BLEDevice {
        val device = scanResult.device
        val scanRecord = scanResult.scanRecord
        
        // Extract manufacturer data
        val manufacturerData = scanRecord?.manufacturerSpecificData?.let { sparseArray ->
            val entries = mutableListOf<ManufacturerDataEntry>()
            for (i in 0 until sparseArray.size()) {
                val key = sparseArray.keyAt(i)
                val value = sparseArray.get(key)
                
                // Create direct ByteBuffer as required by ArrayBuffer.wrap()
                val directBuffer = java.nio.ByteBuffer.allocateDirect(value.size)
                directBuffer.put(value)
                directBuffer.flip()
                
                entries.add(ManufacturerDataEntry(
                    id = key.toString(),
                    data = ArrayBuffer.wrap(directBuffer)
                ))
            }
            ManufacturerData(companyIdentifiers = entries.toTypedArray())
        } ?: ManufacturerData(companyIdentifiers = emptyArray())
        
        // Extract service data
        val serviceData = scanRecord?.serviceData?.let { dataMap ->
            val entries = mutableListOf<ServiceDataEntry>()
            for ((uuid, value) in dataMap) {
                // Create direct ByteBuffer as required by ArrayBuffer.wrap()
                val directBuffer = java.nio.ByteBuffer.allocateDirect(value.size)
                directBuffer.put(value)
                directBuffer.flip()

                entries.add(ServiceDataEntry(
                    uuid = uuid.toString(),
                    data = ArrayBuffer.wrap(directBuffer)
                ))
            }
            ServiceData(services = entries.toTypedArray())
        } ?: ServiceData(services = emptyArray())

        // Extract service UUIDs
        val serviceUUIDs = scanRecord?.serviceUuids?.map { it.toString() }?.toTypedArray() ?: emptyArray()

        return BLEDevice(
            id = device.address,
            name = device.name ?: "",
            rssi = scanResult.rssi.toDouble(),
            manufacturerData = manufacturerData,
            serviceData = serviceData,
            serviceUUIDs = serviceUUIDs,
            isConnectable = true, // Assume scannable devices are connectable
            isConnected = false // Scanned devices are not yet connected
        )
    }
    
    private fun createAndroidScanFilters(filter: com.margelo.nitro.co.zyke.ble.ScanFilter): List<android.bluetooth.le.ScanFilter> {
        val filters = mutableListOf<android.bluetooth.le.ScanFilter>()
        
        // Add service UUID filters
        filter.serviceUUIDs.forEach { serviceId ->
            try {
                val builder = android.bluetooth.le.ScanFilter.Builder()
                val uuid = UUID.fromString(serviceId)
                builder.setServiceUuid(ParcelUuid(uuid))
                filters.add(builder.build())
            } catch (e: Exception) {
                // Invalid UUID, skip
            }
        }
        
        // If no specific filters, add empty filter to scan all devices
        if (filters.isEmpty()) {
            val builder = android.bluetooth.le.ScanFilter.Builder()
            filters.add(builder.build())
        }
        
        return filters
    }
    
    private fun createGattCallback(deviceId: String): BluetoothGattCallback {
        return object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                when (newState) {
                    BluetoothProfile.STATE_CONNECTED -> {
                        var connectCb: ((Boolean, String, BLENativeError?) -> Unit)? = null
                        synchronized(connectionLock) {
                            val client = gattClients[deviceId]
                            // Only the current client, and only while it is connecting (a client being
                            // torn down stays torn down).
                            if (client == null || client.gatt !== gatt || client.phase != GattPhase.CONNECTING) {
                                return
                            }
                            // Reset before READY is visible, so an MTU request made right after a
                            // repeated connect() resolves is not wiped.
                            clearMtuGateState(deviceId)
                            client.phase = GattPhase.READY
                            // Mutate the record in place: deferred work (discoverServices behind the
                            // MTU gate) holds a reference to it, so replacing it would orphan that state.
                            deviceCallbacks.compute(deviceId) { _, callbacks ->
                                connectCb = callbacks?.connectCallback
                                callbacks?.apply { connectCallback = null }
                            }
                        }
                        connectCb?.invoke(true, deviceId, null)
                    }
                    BluetoothProfile.STATE_DISCONNECTED -> finishTeardown(deviceId, gatt, status)
                }
            }

            override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
                // Use the deviceId captured for this callback so the gate key always matches the
                // one markMtuInFlight() recorded under. Settle only for the current client, under
                // the client lock (settleMtu posts the deferred discovery; it calls no user code).
                claimIfCurrentClient(deviceId, gatt) { settleMtu(deviceId) }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                // Claim the one-time discovery callback atomically with the client check.
                val serviceDiscoveryCallback = claimIfCurrentClient(deviceId, gatt) {
                    deviceCallbacks[deviceId]?.let { record ->
                        record.serviceDiscoveryCallback.also { record.serviceDiscoveryCallback = null }
                    }
                } ?: return

                if (status == BluetoothGatt.GATT_SUCCESS) {
                    serviceDiscoveryCallback(true, null)
                } else {
                    serviceDiscoveryCallback(false, gattOperationError(status, "Service discovery failed with status: $status"))
                }
            }

            override fun onCharacteristicRead(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
                // Handle characteristic read result
                val characteristicId = characteristic.uuid.toString()
                val callbackKey = "$deviceId:$characteristicId"

                claimIfCurrentClient(deviceId, gatt) { readCallbacks.remove(callbackKey) }?.let { callback ->
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        val value = characteristic.value ?: byteArrayOf()
                        // Create direct ByteBuffer as required by ArrayBuffer.wrap()
                        val directBuffer = java.nio.ByteBuffer.allocateDirect(value.size)
                        directBuffer.put(value)
                        directBuffer.flip()
                        val data = ArrayBuffer.wrap(directBuffer)
                        callback(true, data, null)
                    } else {
                        callback(false, ArrayBuffer.allocate(0), gattOperationError(status, "Read failed with status: $status"))
                    }
                }
            }
            
            override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
                // Handle characteristic write result
                val characteristicId = characteristic.uuid.toString()
                val callbackKey = "$deviceId:$characteristicId"

                claimIfCurrentClient(deviceId, gatt) { writeCallbacks.remove(callbackKey) }?.let { callback ->
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        // Get response data from characteristic value (may be null/empty for acknowledgments)
                        val responseData = characteristic.value ?: byteArrayOf()
                        val directBuffer = java.nio.ByteBuffer.allocateDirect(responseData.size)
                        directBuffer.put(responseData)
                        directBuffer.flip()
                        val arrayBuffer = ArrayBuffer.wrap(directBuffer)
                        callback(true, arrayBuffer, null)
                    } else {
                        callback(false, ArrayBuffer.allocate(0), gattOperationError(status, "Write failed with status: $status"))
                    }
                }
            }
            
            override fun onReadRemoteRssi(gatt: BluetoothGatt, rssi: Int, status: Int) {
                claimIfCurrentClient(deviceId, gatt) { rssiCallbacks.remove(deviceId) }?.let { callback ->
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        callback(true, rssi.toDouble(), null)
                    } else {
                        callback(false, 0.0, gattOperationError(status, "RSSI read failed with status: $status"))
                    }
                }
            }
            
            override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
                // Handle characteristic notifications
                val characteristicId = characteristic.uuid.toString()
                val serviceId = characteristic.service?.uuid?.toString()
                if (serviceId == null) {
                    android.util.Log.w("BleNitro", "onCharacteristicChanged: characteristic.service is null for $characteristicId")
                    return
                }
                val subscriptionKey = "$serviceId:$characteristicId"
                // Look the handler up atomically with the client check; invoke it outside the lock.
                val handler = claimIfCurrentClient(deviceId, gatt) {
                    deviceCallbacks[deviceId]?.characteristicSubscriptions?.get(subscriptionKey)
                } ?: return
                val value = characteristic.value ?: byteArrayOf()

                // Create direct ByteBuffer as required by ArrayBuffer.wrap()
                val directBuffer = java.nio.ByteBuffer.allocateDirect(value.size)
                directBuffer.put(value)
                directBuffer.flip()

                handler(characteristicId, ArrayBuffer.wrap(directBuffer))
            }
            
            override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
                // Handle descriptor write (for enabling/disabling notifications). Only the completion
                // of the write in flight, from its exact GATT client, may finish it. If retirement
                // (or a failed start) claimed it first, this completion is ignored.
                val completed = claimActiveDescriptorWrite { it.gatt === gatt && it.descriptor.uuid == descriptor.uuid }
                if (completed != null) {
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        completed.callback(true, null)
                    } else {
                        completed.callback(false, gattOperationError(status, "Descriptor write failed with status: $status"))
                    }
                }

                // Process next queued operation
                processNextGattOperation()
            }
        }
    }

    private fun runOrDeferDiscovery(deviceId: String, startDiscovery: () -> Unit) {
        val shouldStartNow = synchronized(mtuGateLock) {
            if (mtuInFlight[deviceId] == true) {
                pendingDiscovery[deviceId] = startDiscovery
                false
            } else {
                true
            }
        }

        if (shouldStartNow) {
            startDiscovery()
        }
    }

    private fun markMtuInFlight(deviceId: String) {
        synchronized(mtuGateLock) {
            mtuInFlight[deviceId] = true
            mtuFallbackRunnables.remove(deviceId)?.let { mtuHandler.removeCallbacks(it) }
            val runnable = Runnable { settleMtu(deviceId) }
            mtuFallbackRunnables[deviceId] = runnable
            mtuHandler.postDelayed(runnable, mtuSettleFallbackMs)
        }
    }

    private fun settleMtu(deviceId: String) {
        val discoveryToStart = synchronized(mtuGateLock) {
            mtuInFlight.remove(deviceId)
            mtuFallbackRunnables.remove(deviceId)?.let { mtuHandler.removeCallbacks(it) }
            pendingDiscovery.remove(deviceId)
        }
        // settleMtu can be invoked from the binder thread (onMtuChanged) or the main
        // thread (fallback). Start the deferred discovery on the main looper so GATT
        // operations are always issued from a single, consistent thread.
        discoveryToStart?.let { mtuHandler.post(it) }
    }

    /**
     * Releases a GATT client after STATE_DISCONNECTED (or the teardown timeout) and settles its
     * callbacks. Only the client that is current for the device is closed and clears the device's
     * state; a callback for any other client is ignored. Then runs connect() calls deferred during
     * teardown.
     */
    private fun finishTeardown(deviceId: String, gatt: BluetoothGatt, status: Int) {
        var cb: DeviceCallbacks? = null
        var deferred: List<DeferredConnect> = emptyList()
        synchronized(connectionLock) {
            val client = gattClients[deviceId]
            // A client that is no longer current was already retired and closed (a late callback, or
            // the teardown timeout after STATE_DISCONNECTED arrived): nothing to do.
            if (client == null || client.gatt !== gatt) return
            // Retire the client completely before the device can get a new one: close it and clear
            // its device-keyed state while still holding the lock, so a connect() waiting on the lock
            // starts from a clean slate and this teardown cannot touch the replacement's state.
            retireClientLocked(deviceId, gatt)
            cb = deviceCallbacks.remove(deviceId)
            deferred = deferredConnects.remove(deviceId) ?: emptyList()
            if (deferred.isNotEmpty()) {
                replayingConnects[deviceId] = (replayingConnects[deviceId] ?: emptyList()) + deferred
            }
        }
        releaseGattOperations(gatt)

        val interrupted = status != BluetoothGatt.GATT_SUCCESS
        // If a discoverServices() call was still in flight (or deferred behind an MTU request), it
        // will never receive onServicesDiscovered now. Fail it so the JS promise does not hang.
        cb?.serviceDiscoveryCallback?.invoke(false, libraryError(BleNitroLibraryErrorCode.DISCONNECTED_DURING_OPERATION, "Disconnected before service discovery completed"))
        val pendingConnect = cb?.connectCallback
        if (pendingConnect != null) {
            // STATE_CONNECTED never arrived (it clears connectCallback), so this is a failed
            // connect. Settle the connect() promise and, like iOS didFailToConnect, emit no
            // disconnect event for a link that never existed.
            pendingConnect(false, deviceId, if (interrupted) gattConnectionError(status, "Connection failed with status: $status") else libraryError(BleNitroLibraryErrorCode.UNKNOWN, "Connection failed"))
        } else {
            cb?.disconnectCallback?.invoke(deviceId, interrupted, if (interrupted) gattConnectionError(status, "Connection lost") else null)
        }

        // Replay under connectionLock (re-entrant; connect() opens its client under the same lock),
        // so a disconnect() never falls between this teardown and the replacement client: before the
        // replay it finds the connects in replayingConnects and cancels them, after it finds the new
        // CONNECTING client and cancels that. No other client can open in between, because connect()
        // joins replayingConnects while it is non-empty; the first replayed connect opens the client
        // and the rest join it.
        if (deferred.isNotEmpty()) {
            synchronized(connectionLock) {
                val replay = replayingConnects.remove(deviceId) ?: return@synchronized
                replay.forEach { connect(deviceId, it.callback, it.disconnectCallback, it.autoConnectAndroid) }
            }
        }
    }

    /**
     * Removes the device's current client and releases it: clears the MTU/discovery gate state,
     * disconnects if asked, and closes the client. Platform exceptions are swallowed so the client is
     * always retired. Callers hold connectionLock.
     */
    private fun retireClientLocked(deviceId: String, gatt: BluetoothGatt, disconnectFirst: Boolean = false) {
        gattClients.remove(deviceId)
        unregisterAdapterOffReceiverIfIdleLocked()
        connectedDevices.remove(deviceId)
        clearMtuGateState(deviceId)
        if (disconnectFirst) {
            try { gatt.disconnect() } catch (e: Exception) {
                android.util.Log.w("BleNitro", "disconnect() failed while retiring GATT client for $deviceId: ${e.message}")
            }
        }
        try { gatt.close() } catch (e: Exception) {
            android.util.Log.w("BleNitro", "close() failed while retiring GATT client for $deviceId: ${e.message}")
        }
    }

    /**
     * Runs claim (which takes the operation state a GATT callback settles) only while gatt is the
     * device's current client, under the same lock retirement and reconnects use: the identity check
     * and the claim are atomic, so a retired client can never take a replacement's state. Returns
     * null for a retired client. Invoke user callbacks with the result, outside the lock.
     */
    private inline fun <T> claimIfCurrentClient(deviceId: String, gatt: BluetoothGatt, claim: () -> T): T? =
        synchronized(connectionLock) {
            if (gattClients[deviceId]?.gatt === gatt) claim() else null
        }

    /**
     * Fails and removes the GATT operations of a retired client: the descriptor write in flight (a
     * closed client never completes it, which would block the shared queue for every device) and any
     * still queued. Then lets the queue continue. Call without holding connectionLock.
     */
    private fun releaseGattOperations(gatt: BluetoothGatt) {
        val failed = mutableListOf<GattOperation.WriteDescriptor>()
        synchronized(gattOperationLock) {
            val active = activeDescriptorWrite
            if (active != null && active.gatt === gatt) {
                // Claimed here, so a completion that races this retirement is ignored.
                activeDescriptorWrite = null
                failed.add(active)
            }
            gattOperationQueue.filter { it is GattOperation.WriteDescriptor && it.gatt === gatt }.forEach { op ->
                if (gattOperationQueue.remove(op) && op is GattOperation.WriteDescriptor) failed.add(op)
            }
        }
        val error = libraryError(BleNitroLibraryErrorCode.DISCONNECTED_DURING_OPERATION, "Disconnected before the descriptor write completed")
        failed.forEach { it.callback(false, error) }
        processNextGattOperation()
    }

    /**
     * Clears the write in flight if it matches; the caller then owns its outcome and invokes its
     * callback outside the lock. Returns null when another path (completion, failed start,
     * retirement) already claimed it.
     */
    private inline fun claimActiveDescriptorWrite(matches: (GattOperation.WriteDescriptor) -> Boolean): GattOperation.WriteDescriptor? =
        synchronized(gattOperationLock) {
            val active = activeDescriptorWrite
            if (active != null && matches(active)) {
                activeDescriptorWrite = null
                active
            } else {
                null
            }
        }

    private fun clearMtuGateState(deviceId: String) {
        synchronized(mtuGateLock) {
            mtuInFlight.remove(deviceId)
            pendingDiscovery.remove(deviceId)
            mtuFallbackRunnables.remove(deviceId)?.let { mtuHandler.removeCallbacks(it) }
        }
    }

    private fun mapAndroidConnectionPriority(androidConnectionPriority: AndroidConnectionPriority): Int {
        return when (androidConnectionPriority) {
            AndroidConnectionPriority.HIGH -> BluetoothGatt.CONNECTION_PRIORITY_HIGH
            AndroidConnectionPriority.LOWPOWER -> BluetoothGatt.CONNECTION_PRIORITY_LOW_POWER
            AndroidConnectionPriority.BALANCED -> BluetoothGatt.CONNECTION_PRIORITY_BALANCED
        }
    }

    /**
     * Enqueue a GATT operation to be executed sequentially.
     * Android BLE requires that only one GATT operation runs at a time.
     */
    private fun enqueueGattOperation(operation: GattOperation) {
        gattOperationQueue.add(operation)
        processNextGattOperation()
    }

    /**
     * Process the next GATT operation in the queue if none is currently running.
     */
    private fun processNextGattOperation() {
        while (true) {
            // Install the next write as the one in flight, unless one already is.
            val operation: GattOperation.WriteDescriptor = synchronized(gattOperationLock) {
                if (activeDescriptorWrite != null) return
                when (val next = gattOperationQueue.poll() ?: return) {
                    is GattOperation.WriteDescriptor -> next.also { activeDescriptorWrite = it }
                }
            }

            // Submit outside the lock. A refused or throwing start (e.g. BLUETOOTH_CONNECT revoked)
            // never escapes to the caller: it fails this exact operation, if no other path claimed
            // it meanwhile, and moves on to the next one.
            val startError: BLENativeError? = try {
                operation.descriptor.value = operation.value
                if (operation.gatt.writeDescriptor(operation.descriptor)) {
                    null
                } else {
                    libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to initiate descriptor write")
                }
            } catch (e: Exception) {
                libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Descriptor write error: ${e.message}")
            }
            // Started: its completion or the retirement of its client continues the queue.
            if (startError == null) return
            claimActiveDescriptorWrite { it === operation }?.let { it.callback(false, startError) }
        }
    }

    override fun setRestoreStateCallback(callback: (restoredPeripherals: Array<BLEDevice>) -> Unit) {
        restoreStateCallback = { devices -> callback(devices.toTypedArray()) }
        return
    }

    // iOS-only method, no-op on Android
    override fun iosLazyInit() {
    }

    // Scanning operations
    override fun startScan(filter: com.margelo.nitro.co.zyke.ble.ScanFilter, callback: (device: Variant_NullType_BLEDevice?, error: BLENativeError?) -> Unit) {
        try {
            initializeBluetoothIfNeeded()
            val adapter = bluetoothAdapter
            if (adapter == null || !adapter.isEnabled) {
                callback(null, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth is not enabled"))
                return
            }
            
            if (isCurrentlyScanning) {
                return
            }
            
            // Clear discovered devices for fresh scan session
            discoveredDevicesInCurrentScan.clear()
            
            // Initialize scanner
            bleScanner = adapter.bluetoothLeScanner
            if (bleScanner == null) {
                callback(null, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth LE scanner not available"))
                return
            }
            deviceFoundCallback = callback
            
            // Create scan callback
            scanCallback = object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult) {
                    val device = createBLEDeviceFromScanResult(result)
                    
                    // Apply RSSI threshold filtering
                    if (device.rssi < filter.rssiThreshold) {
                        return
                    }
                    
                    // Apply application-level duplicate filtering if needed
                    if (!filter.allowDuplicates) {
                        if (discoveredDevicesInCurrentScan.contains(device.id)) {
                            return // Skip duplicate
                        }
                        discoveredDevicesInCurrentScan.add(device.id)
                    }
                    
                    callback(Variant_NullType_BLEDevice.create(device), null)
                }
                
                override fun onBatchScanResults(results: MutableList<ScanResult>) {
                    results.forEach { result ->
                        val device = createBLEDeviceFromScanResult(result)
                        
                        // Apply RSSI threshold filtering
                        if (device.rssi < filter.rssiThreshold) {
                            return@forEach
                        }
                        
                        // Apply application-level duplicate filtering if needed
                        if (!filter.allowDuplicates) {
                            if (discoveredDevicesInCurrentScan.contains(device.id)) {
                                return@forEach // Skip duplicate
                            }
                            discoveredDevicesInCurrentScan.add(device.id)
                        }
                        
                        callback(Variant_NullType_BLEDevice.create(device), null)
                    }
                }
                
                override fun onScanFailed(errorCode: Int) {
                    val errorMessage = when (errorCode) {
                        ScanCallback.SCAN_FAILED_ALREADY_STARTED -> "Scan already started"
                        ScanCallback.SCAN_FAILED_APPLICATION_REGISTRATION_FAILED -> "App registration failed"
                        ScanCallback.SCAN_FAILED_FEATURE_UNSUPPORTED -> "Feature unsupported"
                        ScanCallback.SCAN_FAILED_INTERNAL_ERROR -> "Internal error"
                        ScanCallback.SCAN_FAILED_OUT_OF_HARDWARE_RESOURCES -> "Out of hardware resources"
                        ScanCallback.SCAN_FAILED_SCANNING_TOO_FREQUENTLY -> "Scanning too frequently"
                        else -> "Scan failed with error code: $errorCode"
                    }
                    callback(null, scanError(errorCode, errorMessage))
                    stopScan()
                }
            }
            
            // Create scan filters and settings
            val scanFilters = createAndroidScanFilters(filter)
            val scanMode = when (filter.androidScanMode) {
                AndroidScanMode.LOWLATENCY -> ScanSettings.SCAN_MODE_LOW_LATENCY
                AndroidScanMode.LOWPOWER -> ScanSettings.SCAN_MODE_LOW_POWER
                AndroidScanMode.BALANCED -> ScanSettings.SCAN_MODE_BALANCED
                AndroidScanMode.OPPORTUNISTIC -> ScanSettings.SCAN_MODE_OPPORTUNISTIC
            }
            
            val scanSettingsBuilder = ScanSettings.Builder()
                .setScanMode(scanMode)
                .setReportDelay(0) // Report each advertisement individually
            
            // Always use CALLBACK_TYPE_ALL_MATCHES for application-level duplicate filtering
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                scanSettingsBuilder.setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
            }
            
            val scanSettings = scanSettingsBuilder.build()
            
            // Start scanning
            bleScanner?.startScan(scanFilters, scanSettings, scanCallback)
            isCurrentlyScanning = true
            
        } catch (e: SecurityException) {
            isCurrentlyScanning = false
            callback(null, libraryError(BleNitroLibraryErrorCode.PERMISSION_DENIED, "Permission denied"))
        } catch (e: Exception) {
            isCurrentlyScanning = false
            callback(null, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Scan error: ${e.message}"))
        }
    }

    override fun stopScan(): Boolean {
        return try {
            if (scanCallback != null && isCurrentlyScanning) {
                bleScanner?.stopScan(scanCallback)
            }
            isCurrentlyScanning = false
            scanCallback = null
            deviceFoundCallback = null
            bleScanner = null
            discoveredDevicesInCurrentScan.clear() // Clear discovered devices for next scan session
            true
        } catch (e: Exception) {
            isCurrentlyScanning = false
            scanCallback = null
            deviceFoundCallback = null
            bleScanner = null
            discoveredDevicesInCurrentScan.clear()
            false
        }
    }

    override fun isScanning(): Boolean {
        return isCurrentlyScanning
    }

    // Device discovery
    override fun getConnectedDevices(services: Array<String>): Array<BLEDevice> {
        return try {
            val bluetoothManager = appContext?.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            val connectedDevices = bluetoothManager?.getConnectedDevices(BluetoothProfile.GATT) ?: emptyList()
            
            connectedDevices.map { device ->
                BLEDevice(
                    id = device.address,
                    name = device.name ?: "",
                    rssi = 0.0, // RSSI not available for already connected devices
                    manufacturerData = ManufacturerData(companyIdentifiers = emptyArray()),
                    serviceData = ServiceData(services = emptyArray()),
                    serviceUUIDs = emptyArray(), // Service UUIDs not available without service discovery
                    isConnectable = true,
                    isConnected = true
                )
            }.toTypedArray()
        } catch (e: Exception) {
            emptyArray()
        }
    }

    // Connection management
    override fun connect(
        deviceId: String,
        callback: (success: Boolean, deviceId: String, error: BLENativeError?) -> Unit,
        disconnectCallback: ((deviceId: String, interrupted: Boolean, error: BLENativeError?) -> Unit)?,
        autoConnectAndroid: Boolean?
    ) {
        try {
            initializeBluetoothIfNeeded()
            val adapter = bluetoothAdapter
            if (adapter == null) {
                callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth not available"))
                return
            }
            
            // getRemoteDevice() throws for a malformed address; report it as
            // DEVICE_NOT_FOUND like iOS does for an unknown identifier.
            val device = if (BluetoothAdapter.checkBluetoothAddress(deviceId)) adapter.getRemoteDevice(deviceId) else null
            if (device == null) {
                callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_FOUND, "Device not found"))
                return
            }
            
            val context = appContext
            if (context == null) {
                callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.CONTEXT_UNAVAILABLE, "Context not available"))
                return
            }

            // At most one GATT client of this app per device (a second one would leak and count
            // against the GATT client limit). The decision is made under connectionLock, the same
            // lock the connection-state callback transitions under, so it cannot race a transition.
            // The callback record is updated in place, never replaced, so subscriptions and deferred
            // discovery keep working; onDisconnect is replaced only when one is passed.
            var resolveNow = false
            var openFailed = false
            var bluetoothUnavailable = false
            var staleGatt: BluetoothGatt? = null
            // Queried before locking: it is a binder call, and GATT callbacks wait on connectionLock.
            val systemLinkUp = isSystemLinkUp(device)
            synchronized(connectionLock) {
                val client = gattClients[deviceId]
                when (client?.phase) {
                    GattPhase.READY -> {
                        if (!systemLinkUp) {
                            client.phase = GattPhase.DISCONNECTING
                            deferredConnects.getOrPut(deviceId) { mutableListOf() }
                                .add(DeferredConnect(callback, disconnectCallback, autoConnectAndroid))
                            staleGatt = client.gatt
                            return@synchronized
                        }
                        deviceCallbacks.compute(deviceId) { _, existing ->
                            (existing ?: DeviceCallbacks()).apply {
                                if (disconnectCallback != null) this.disconnectCallback = disconnectCallback
                            }
                        }
                        resolveNow = true
                    }
                    GattPhase.CONNECTING -> {
                        // Join the pending connect: both callers settle together (on success,
                        // failure or cancellation).
                        deviceCallbacks.compute(deviceId) { _, existing ->
                            (existing ?: DeviceCallbacks()).apply {
                                val pending = connectCallback
                                connectCallback = if (pending == null) callback else { success, id, error ->
                                    pending(success, id, error)
                                    callback(success, id, error)
                                }
                                if (disconnectCallback != null) this.disconnectCallback = disconnectCallback
                            }
                        }
                    }
                    GattPhase.DISCONNECTING -> {
                        // The client is closing: connect again once teardown has finished.
                        deferredConnects.getOrPut(deviceId) { mutableListOf() }
                            .add(DeferredConnect(callback, disconnectCallback, autoConnectAndroid))
                    }
                    null -> {
                        val replaying = replayingConnects[deviceId]
                        if (replaying != null) {
                            // A teardown is about to replay connects for this device: join them, so
                            // one client opens for all of them and disconnect() cancels them together.
                            replayingConnects[deviceId] = replaying + DeferredConnect(callback, disconnectCallback, autoConnectAndroid)
                            return@synchronized
                        }
                        if (!adapter.isEnabled) {
                            bluetoothUnavailable = true
                            return@synchronized
                        }
                        // No client of ours (possibly connected at the system level): open one.
                        // Its state-change callbacks block on connectionLock until it is registered.
                        val gatt = device.connectGatt(context, autoConnectAndroid ?: false, createGattCallback(deviceId))
                        if (gatt == null) {
                            openFailed = true
                        } else {
                            deviceCallbacks[deviceId] = DeviceCallbacks(
                                connectCallback = callback,
                                disconnectCallback = disconnectCallback
                            )
                            gattClients[deviceId] = GattClient(gatt, GattPhase.CONNECTING)
                            connectedDevices[deviceId] = gatt
                            registerAdapterOffReceiverLocked()
                        }
                    }
                }
            }
            staleGatt?.let {
                finishTeardown(deviceId, it, BluetoothGatt.GATT_FAILURE)
                return
            }
            if (resolveNow) callback(true, deviceId, null)
            if (bluetoothUnavailable) callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth is not enabled"))
            if (openFailed) callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to open GATT client"))

        } catch (e: SecurityException) {
            callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.PERMISSION_DENIED, "Permission denied"))
        } catch (e: Exception) {
            callback(false, deviceId, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Connection error: ${e.message}"))
        }
    }

    override fun disconnect(deviceId: String, callback: (success: Boolean, error: BLENativeError?) -> Unit) {
        try {
            var gatt: BluetoothGatt? = null
            var phaseBefore: GattPhase? = null
            var pendingConnect: ((Boolean, String, BLENativeError?) -> Unit)? = null
            var pendingDiscovery: ((Boolean, BLENativeError?) -> Unit)? = null
            var deferred: List<DeferredConnect> = emptyList()
            synchronized(connectionLock) {
                // connect() calls waiting for a teardown are cancelled by it, whether the teardown is
                // still running (deferredConnects) or has finished and not replayed them yet
                // (replayingConnects). Claimed whatever the current client is.
                deferred = (replayingConnects.remove(deviceId) ?: emptyList()) +
                    (deferredConnects.remove(deviceId) ?: emptyList())
                val client = gattClients[deviceId] ?: return@synchronized
                gatt = client.gatt
                phaseBefore = client.phase
                when (client.phase) {
                    GattPhase.CONNECTING -> {
                        // Never connected: cancel the pending connect and release the client now,
                        // under the lock. A closed client gets no more callbacks, so nothing waits on
                        // STATE_DISCONNECTED.
                        retireClientLocked(deviceId, client.gatt, disconnectFirst = true)
                        val record = deviceCallbacks.remove(deviceId)
                        pendingConnect = record?.connectCallback
                        pendingDiscovery = record?.serviceDiscoveryCallback
                    }
                    GattPhase.READY -> client.phase = GattPhase.DISCONNECTING
                    GattPhase.DISCONNECTING -> {}
                }
            }
            val cancelled = libraryError(BleNitroLibraryErrorCode.CONNECTION_CANCELLED, "Connection cancelled")
            val closingGatt = gatt
            if (closingGatt == null) {
                if (deferred.isNotEmpty()) {
                    deferred.forEach { it.callback(false, deviceId, cancelled) }
                    callback(true, null)
                } else {
                    callback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                }
                return
            }

            deferred.forEach { it.callback(false, deviceId, cancelled) }
            pendingConnect?.invoke(false, deviceId, cancelled)
            pendingDiscovery?.invoke(false, libraryError(BleNitroLibraryErrorCode.DISCONNECTED_DURING_OPERATION, "Disconnected before service discovery completed"))

            if (phaseBefore == GattPhase.CONNECTING) {
                releaseGattOperations(closingGatt)
            } else {
                // Arm the fallback before calling into the platform, so nothing can leave the
                // client stuck in DISCONNECTING with connect() calls queued behind it.
                if (phaseBefore == GattPhase.READY) {
                    teardownHandler.postDelayed(
                        { finishTeardown(deviceId, closingGatt, BluetoothGatt.GATT_SUCCESS) },
                        teardownTimeoutMs
                    )
                }
                try {
                    closingGatt.disconnect()
                } catch (e: Exception) {
                    // The platform refused (e.g. BLUETOOTH_CONNECT revoked): retire this exact client
                    // now and settle its callbacks instead of waiting for a STATE_DISCONNECTED that
                    // may never come.
                    finishTeardown(deviceId, closingGatt, BluetoothGatt.GATT_SUCCESS)
                    callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Disconnect error: ${e.message}"))
                    return
                }
            }
            callback(true, null)
        } catch (e: Exception) {
            callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Disconnect error: ${e.message}"))
        }
    }

    // System-wide, not per app: "disconnected" means our link is gone, "connected" may be another app's link.
    private fun isSystemLinkUp(device: BluetoothDevice): Boolean {
        val manager = appContext?.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager ?: return false
        return manager.getConnectionState(device, BluetoothProfile.GATT) == BluetoothProfile.STATE_CONNECTED
    }

    override fun isConnected(deviceId: String): Boolean {
        val gatt = connectedDevices[deviceId] ?: return false
        return isSystemLinkUp(gatt.device)
    }

    override fun requestMTU(deviceId: String, mtu: Double): Double {
        return try {
            val gatt = connectedDevices[deviceId]
            if (gatt != null) {
                val success = gatt.requestMtu(mtu.toInt())
                if (success) {
                    markMtuInFlight(deviceId)
                }
                if (success) mtu else 0.0
            } else {
                0.0
            }
        } catch (e: Exception) {
            0.0
        }
    }

    override fun requestConnectionPriority(deviceId: String, androidConnectionPriority: AndroidConnectionPriority): Boolean {
        return try {
            val gatt = connectedDevices[deviceId] ?: return false
            gatt.requestConnectionPriority(mapAndroidConnectionPriority(androidConnectionPriority))
        } catch (_: Exception) {
            false
        }
    }

    override fun readRSSI(deviceId: String, callback: (success: Boolean, rssi: Double, error: BLENativeError?) -> Unit) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt == null) {
                callback(false, 0.0, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                return
            }
            
            // Store callback for when RSSI is read
            rssiCallbacks[deviceId] = callback
            
            // Initiate RSSI read
            val success = gatt.readRemoteRssi()
            if (!success) {
                rssiCallbacks.remove(deviceId)
                callback(false, 0.0, libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to initiate RSSI read"))
            }
            
        } catch (e: Exception) {
            rssiCallbacks.remove(deviceId)
            callback(false, 0.0, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "RSSI read error: ${e.message}"))
        }
    }

    // Service discovery
    override fun discoverServices(deviceId: String, callback: (success: Boolean, error: BLENativeError?) -> Unit) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt != null) {
                val callbacks = deviceCallbacks[deviceId]
                if (callbacks != null) {
                    // Store the callback for when service discovery completes
                    callbacks.serviceDiscoveryCallback = callback
                    
                    runOrDeferDiscovery(deviceId) {
                        // Start service discovery
                        val success = gatt.discoverServices()
                        if (!success) {
                            // Clear callback and report failure immediately
                            callbacks.serviceDiscoveryCallback = null
                            callback(false, libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to start service discovery"))
                        }
                        // If success, the callback will be invoked in onServicesDiscovered
                    }
                } else {
                    callback(false, libraryError(BleNitroLibraryErrorCode.CONNECTION_STATE_NOT_FOUND, "Device callback not found"))
                }
            } else {
                callback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
            }
        } catch (e: Exception) {
            callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Service discovery error: ${e.message}"))
        }
    }

    override fun discoverServicesWithCharacteristics(deviceId: String, callback: (success: Boolean, error: BLENativeError?) -> Unit) {
        // On Android, discoverServices() already discovers characteristics automatically.
        // Delegate directly to discoverServices.
        discoverServices(deviceId, callback)
    }

    override fun getServices(deviceId: String): Array<String> {
        return try {
            val gatt = connectedDevices[deviceId]
            gatt?.services?.map { service ->
                service.uuid.toString()
            }?.toTypedArray() ?: emptyArray()
        } catch (e: Exception) {
            emptyArray()
        }
    }

    override fun getCharacteristics(deviceId: String, serviceId: String): Array<String> {
        return try {
            val gatt = connectedDevices[deviceId]
            val service = gatt?.getService(UUID.fromString(serviceId))
            service?.characteristics?.map { characteristic ->
                characteristic.uuid.toString()
            }?.toTypedArray() ?: emptyArray()
        } catch (e: Exception) {
            emptyArray()
        }
    }

    // Characteristic operations
    override fun readCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: (success: Boolean, data: ArrayBuffer, error: BLENativeError?) -> Unit
    ) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                return
            }

            val service = gatt.getService(UUID.fromString(serviceId))
            if (service == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.SERVICE_NOT_FOUND, "Service not found"))
                return
            }

            val characteristic = service.getCharacteristic(UUID.fromString(characteristicId))
            if (characteristic == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.CHARACTERISTIC_NOT_FOUND, "Characteristic not found"))
                return
            }

            // Store callback for when read completes in onCharacteristicRead
            val callbackKey = "$deviceId:$characteristicId"
            readCallbacks[callbackKey] = callback

            // Initiate the read operation
            val success = gatt.readCharacteristic(characteristic)
            if (!success) {
                // Remove callback and report failure immediately
                readCallbacks.remove(callbackKey)
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to initiate read operation"))
            }
            // If success, wait for onCharacteristicRead callback

        } catch (e: Exception) {
            callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Read error: ${e.message}"))
        }
    }

    override fun writeCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        data: ArrayBuffer,
        withResponse: Boolean,
        callback: (success: Boolean, responseData: ArrayBuffer, error: BLENativeError?) -> Unit
    ) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                return
            }
            
            val service = gatt.getService(UUID.fromString(serviceId))
            if (service == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.SERVICE_NOT_FOUND, "Service not found"))
                return
            }
            
            val characteristic = service.getCharacteristic(UUID.fromString(characteristicId))
            if (characteristic == null) {
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.CHARACTERISTIC_NOT_FOUND, "Characteristic not found"))
                return
            }
            
            // Convert ArrayBuffer to byte array using proper Nitro API
            val byteBuffer = data.getBuffer(copyIfNeeded = true)
            val bytes = ByteArray(byteBuffer.remaining())
            byteBuffer.get(bytes)
            
            characteristic.value = bytes
            characteristic.writeType = if (withResponse) {
                BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            } else {
                BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            }
            
            if (withResponse) {
                // Store callback for when response comes back
                val callbackKey = "$deviceId:$characteristicId"
                writeCallbacks[callbackKey] = callback
            }
            
            val success = gatt.writeCharacteristic(characteristic)
            
            if (!withResponse) {
                // For no response, call callback immediately
                callback(success, ArrayBuffer.allocate(0), if (success) null else libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Write operation failed"))
            } else if (!success) {
                // If write initiation failed, remove callback and notify
                val callbackKey = "$deviceId:$characteristicId"
                writeCallbacks.remove(callbackKey)
                callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Write operation failed to initiate"))
            }
            // If withResponse and success, wait for onCharacteristicWrite
            
        } catch (e: Exception) {
            callback(false, ArrayBuffer.allocate(0), libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Write error: ${e.message}"))
        }
    }

    override fun subscribeToCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        updateCallback: (characteristicId: String, data: ArrayBuffer) -> Unit,
        completionCallback: (success: Boolean, error: BLENativeError?) -> Unit
    ) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt == null) {
                completionCallback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                return
            }

            val service = gatt.getService(UUID.fromString(serviceId))
            if (service == null) {
                completionCallback(false, libraryError(BleNitroLibraryErrorCode.SERVICE_NOT_FOUND, "Service not found"))
                return
            }

            val characteristic = service.getCharacteristic(UUID.fromString(characteristicId))
            if (characteristic == null) {
                completionCallback(false, libraryError(BleNitroLibraryErrorCode.CHARACTERISTIC_NOT_FOUND, "Characteristic not found"))
                return
            }

            // Enable notifications locally
            val success = gatt.setCharacteristicNotification(characteristic, true)
            if (!success) {
                completionCallback(false, libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to enable notifications"))
                return
            }

            val subscriptionKey = "$serviceId:$characteristicId"

            val cccdValue = when (cccdSubscriptionMode(characteristic.properties)) {
                CccdSubscriptionMode.INDICATE -> BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                CccdSubscriptionMode.NOTIFY -> BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                CccdSubscriptionMode.UNSUPPORTED -> {
                    completionCallback(false, libraryError(BleNitroLibraryErrorCode.CHARACTERISTIC_NOT_SUPPORTED, "Characteristic does not support notify or indicate"))
                    return
                }
            }

            // Write to the CCCD descriptor to enable notifications or indications on the remote device.
            // The update callback is stored only after the descriptor write succeeds
            // so that isSubscribedToCharacteristic reflects actual BLE state.
            val descriptor = characteristic.getDescriptor(UUID.fromString("00002902-0000-1000-8000-00805f9b34fb"))
            if (descriptor != null) {
                enqueueGattOperation(
                    GattOperation.WriteDescriptor(
                        gatt = gatt,
                        descriptor = descriptor,
                        value = cccdValue,
                        deviceId = deviceId,
                        callback = { success, error ->
                            if (success) {
                                val callbacks = deviceCallbacks[deviceId]
                                callbacks?.characteristicSubscriptions?.set(subscriptionKey, updateCallback)
                            }
                            completionCallback(success, error)
                        }
                    )
                )
            } else {
                // No CCCD descriptor - store callback and report success
                val callbacks = deviceCallbacks[deviceId]
                callbacks?.characteristicSubscriptions?.set(subscriptionKey, updateCallback)
                completionCallback(true, null)
            }

        } catch (e: Exception) {
            completionCallback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Subscription error: ${e.message}"))
        }
    }

    override fun unsubscribeFromCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String,
        callback: (success: Boolean, error: BLENativeError?) -> Unit
    ) {
        try {
            val gatt = connectedDevices[deviceId]
            if (gatt == null) {
                callback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, "Device not connected"))
                return
            }

            val service = gatt.getService(UUID.fromString(serviceId))
            if (service == null) {
                callback(false, libraryError(BleNitroLibraryErrorCode.SERVICE_NOT_FOUND, "Service not found"))
                return
            }

            val characteristic = service.getCharacteristic(UUID.fromString(characteristicId))
            if (characteristic == null) {
                callback(false, libraryError(BleNitroLibraryErrorCode.CHARACTERISTIC_NOT_FOUND, "Characteristic not found"))
                return
            }

            // Disable notifications locally
            val success = gatt.setCharacteristicNotification(characteristic, false)
            if (!success) {
                callback(false, libraryError(BleNitroLibraryErrorCode.OPERATION_INITIATION_FAILED, "Failed to disable notifications"))
                return
            }

            val subscriptionKey = "$serviceId:$characteristicId"

            // Write to the CCCD descriptor to disable notifications on the remote device.
            // The subscription entry is removed only after the descriptor write succeeds,
            // mirroring the subscribe pattern to avoid a stale-entry race when
            // subscribe and unsubscribe are called in rapid succession.
            val descriptor = characteristic.getDescriptor(UUID.fromString("00002902-0000-1000-8000-00805f9b34fb"))
            if (descriptor != null) {
                enqueueGattOperation(
                    GattOperation.WriteDescriptor(
                        gatt = gatt,
                        descriptor = descriptor,
                        value = BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE,
                        deviceId = deviceId,
                        callback = { success, error ->
                            if (success) {
                                val callbacks = deviceCallbacks[deviceId]
                                callbacks?.characteristicSubscriptions?.remove(subscriptionKey)
                            }
                            callback(success, error)
                        }
                    )
                )
            } else {
                // No CCCD descriptor - remove immediately
                val callbacks = deviceCallbacks[deviceId]
                callbacks?.characteristicSubscriptions?.remove(subscriptionKey)
                callback(true, null)
            }

        } catch (e: Exception) {
            callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Unsubscription error: ${e.message}"))
        }
    }

    override fun isSubscribedToCharacteristic(
        deviceId: String,
        serviceId: String,
        characteristicId: String
    ): Boolean {
        val callbacks = deviceCallbacks[deviceId] ?: return false
        val subscriptionKey = "$serviceId:$characteristicId"
        return callbacks.characteristicSubscriptions.containsKey(subscriptionKey)
    }

    // Bluetooth state management
    override fun requestBluetoothEnable(callback: (success: Boolean, error: BLENativeError?) -> Unit) {
        try {
            initializeBluetoothIfNeeded()
            val adapter = bluetoothAdapter
            if (adapter == null) {
                callback(false, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, "Bluetooth not supported on this device"))
                return
            }
            
            if (adapter.isEnabled) {
                callback(true, null)
                return
            }
            
            // Request user to enable Bluetooth
            try {
                val enableBtIntent = Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE)
                appContext?.let { ctx ->
                    enableBtIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    ctx.startActivity(enableBtIntent)
                    callback(true, null)
                } ?: callback(false, libraryError(BleNitroLibraryErrorCode.CONTEXT_UNAVAILABLE, "Context not available"))
            } catch (securityException: SecurityException) {
                callback(false, libraryError(BleNitroLibraryErrorCode.PERMISSION_DENIED, "Permission denied: Cannot request Bluetooth enable. Please check app permissions."))
            }
            
        } catch (e: Exception) {
            callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Error requesting Bluetooth enable: ${e.message}"))
        }
    }

    override fun state(): BLEState {
        // Check permissions first
        if (!hasBluetoothPermissions()) {
            return BLEState.UNAUTHORIZED
        }
        
        initializeBluetoothIfNeeded()
        val adapter = bluetoothAdapter ?: return BLEState.UNSUPPORTED
        
        return try {
            bluetoothStateToBlEState(adapter.state)
        } catch (securityException: SecurityException) {
            BLEState.UNAUTHORIZED
        }
    }

    override fun subscribeToStateChange(stateCallback: (state: BLEState) -> Unit): OperationResult {
        try {
            val context = appContext ?: return OperationResult(success = false, error = libraryError(BleNitroLibraryErrorCode.CONTEXT_UNAVAILABLE, "Context not available"))
            
            // Unsubscribe from any existing subscription
            unsubscribeFromStateChange()
            
            // Store the callback
            this.stateCallback = stateCallback
            
            // Create and register broadcast receiver
            bluetoothStateReceiver = createBluetoothStateReceiver()
            val intentFilter = IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)
            
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(bluetoothStateReceiver, intentFilter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                context.registerReceiver(bluetoothStateReceiver, intentFilter)
            }
            
            return OperationResult(success = true, error = null)
        } catch (e: Exception) {
            return OperationResult(success = false, error = libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Error subscribing to state changes: ${e.message}"))
        }
    }

    override fun unsubscribeFromStateChange(): OperationResult {
        try {
            // Clear the callback
            this.stateCallback = null
            
            // Unregister broadcast receiver if it exists
            bluetoothStateReceiver?.let { receiver ->
                val context = appContext
                if (context != null) {
                    try {
                        context.unregisterReceiver(receiver)
                    } catch (e: IllegalArgumentException) {
                        // Receiver was not registered, ignore
                    }
                }
                bluetoothStateReceiver = null
            }
            
            return OperationResult(success = true, error = null)
        } catch (e: Exception) {
            return OperationResult(success = false, error = libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, "Error unsubscribing from state changes: ${e.message}"))
        }
    }

    override fun openSettings(): Promise<Unit> {
        val promise = Promise<Unit>()
        try {
            val intent = Intent(Settings.ACTION_BLUETOOTH_SETTINGS)
            appContext?.let { ctx ->
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                ctx.startActivity(intent)
                promise.resolve(Unit)
            } ?: promise.reject(Exception("Context not available"))
        } catch (e: Exception) {
            promise.reject(Exception("Error opening Bluetooth settings: ${e.message}"))
        }
        return promise
    }
}
