import BleNitroNativeFactory, { NativeBleNitro } from './specs/NativeBleNitroFactory';
import {
  ScanFilter as NativeScanFilter,
  BLEDevice as NativeBLEDevice,
  BLEState as NativeBLEState,
  ScanCallback as NativeScanCallback,
  AndroidScanMode as NativeAndroidScanMode,
  AndroidConnectionPriority as NativeAndroidConnectionPriority,
  BLENativeError,
} from './specs/NativeBleNitro';
import {
  BleErrorBase,
  BleNitroError,
  BleNitroLibraryErrorCode,
  BleTimeoutError,
  toBleError,
  toBleErrorOrUnknown,
} from './errors';

// Re-exported for consumers importing it from the `./manager` entry point.
export { BleTimeoutError };

function deviceNotConnectedError(): BleNitroError {
  return new BleNitroError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, 'Device not connected');
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  operation: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BleTimeoutError(operation, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export type ByteArray = number[];

export interface ScanFilter {
  serviceUUIDs?: string[];
  rssiThreshold?: number;
  allowDuplicates?: boolean;
  androidScanMode?: AndroidScanMode;
}

export interface ManufacturerDataEntry {
  id: string;
  data: ByteArray;
}

export interface ManufacturerData {
  companyIdentifiers: ManufacturerDataEntry[];
}

export interface ServiceDataEntry {
  uuid: string;
  data: ByteArray;
}

export interface ServiceData {
  services: ServiceDataEntry[];
}

export interface BLEDevice {
  id: string;
  name: string;
  rssi: number;
  manufacturerData: ManufacturerData;
  serviceData: ServiceData;
  serviceUUIDs: string[];
  isConnectable: boolean;
  isConnected: boolean;
}

export type ScanCallback = (device: BLEDevice) => void;
export type RestoreStateCallback = (connectedPeripherals: BLEDevice[]) => void;
export type ConnectionCallback = (
  success: boolean,
  deviceId: string,
  error?: BleErrorBase
) => void;
export type DisconnectEventCallback = (
  deviceId: string,
  interrupted: boolean,
  error?: BleErrorBase
) => void;
export type OperationCallback = (success: boolean, error?: BleErrorBase) => void;
export type CharacteristicUpdateCallback = (
  characteristicId: string,
  data: ByteArray
) => void;

export type Subscription = {
  remove: () => void;
};

export type AsyncSubscription = {
  remove: () => Promise<void>;
}

export enum BLEState {
  Unknown = 'Unknown',
  Resetting = 'Resetting',
  Unsupported = 'Unsupported',
  Unauthorized = 'Unauthorized',
  PoweredOff = 'PoweredOff',
  PoweredOn = 'PoweredOn',
};

export enum AndroidScanMode {
  LowLatency = 'LowLatency',
  Balanced = 'Balanced',
  LowPower = 'LowPower',
  Opportunistic = 'Opportunistic',
}

export enum AndroidConnectionPriority {
  Balanced = 'Balanced',
  High = 'High',
  LowPower = 'LowPower',
}

export type BleNitroManagerOptions = {
  restoreIdentifier?: string;
  onRestoredState?: RestoreStateCallback;
};

export function mapNativeBLEStateToBLEState(nativeState: NativeBLEState): BLEState {
  const map = {
    0: BLEState.Unknown,
    1: BLEState.Resetting,
    2: BLEState.Unsupported,
    3: BLEState.Unauthorized,
    4: BLEState.PoweredOff,
    5: BLEState.PoweredOn,
  };
  return map[nativeState];
}

export function mapAndroidScanModeToNativeAndroidScanMode(scanMode: AndroidScanMode): NativeAndroidScanMode {
  const map = {
    LowLatency: NativeAndroidScanMode.LowLatency,
    Balanced: NativeAndroidScanMode.Balanced,
    LowPower: NativeAndroidScanMode.LowPower,
    Opportunistic: NativeAndroidScanMode.Opportunistic,
  }
  return map[scanMode];
}

export function mapAndroidConnectionPriorityToNativeAndroidConnectionPriority(priority: AndroidConnectionPriority): NativeAndroidConnectionPriority {
  const map = {
    Balanced: NativeAndroidConnectionPriority.Balanced,
    High: NativeAndroidConnectionPriority.High,
    LowPower: NativeAndroidConnectionPriority.LowPower,
  }
  return map[priority];
}

export function convertNativeBleDeviceToBleDevice(nativeBleDevice: NativeBLEDevice): BLEDevice {
  return {
    ...nativeBleDevice,
    serviceUUIDs: BleNitroManager.normalizeGattUUIDs(nativeBleDevice.serviceUUIDs),
    manufacturerData: {
      companyIdentifiers: nativeBleDevice.manufacturerData.companyIdentifiers.map(entry => ({
        id: entry.id,
        data: arrayBufferToByteArray(entry.data)
      }))
    },
    serviceData: {
      services: nativeBleDevice.serviceData.services.map(entry => ({
        uuid: BleNitroManager.normalizeGattUUID(entry.uuid),
        data: arrayBufferToByteArray(entry.data)
      }))
    }
  }
}

export function arrayBufferToByteArray(buffer: ArrayBuffer): ByteArray {
  return Array.from(new Uint8Array(buffer));
}

export function byteArrayToArrayBuffer(data: ByteArray): ArrayBuffer {
  return new Uint8Array(data).buffer;
}

export class BleNitroManager {
  private _isScanning: boolean = false;

  private _restoredStateCallback: RestoreStateCallback | null;
  private _restoredState: BLEDevice[] | null = null;
  private _restoreStateIdentifier: string | null = null;

  private Instance: NativeBleNitro;

  // Native connect() calls that have not settled yet, counted per device (connects to the same
  // device join natively, so each settles separately). disconnect() reads this to reach native
  // and cancel a pending connect, which isConnected() does not report.
  private _pendingConnects = new Map<string, number>();

  // Devices iOS state restoration reported with a connect still pending (isConnected: false): the
  // system kept a connect request from before the relaunch that no connect() of this manager
  // started, so _pendingConnects does not know it. disconnect() reaches native for these too, which
  // cancels the request. A connect() or disconnect() that settles the device removes it.
  private _restoredPendingConnects = new Set<string>();

  constructor(options?: BleNitroManagerOptions) {
    this._restoredStateCallback = options?.onRestoredState ?? null;
    this._restoreStateIdentifier = options?.restoreIdentifier ?? null;
    this.Instance = BleNitroNativeFactory.create(options?.restoreIdentifier, (peripherals: NativeBLEDevice[]) => this.onNativeRestoreStateCallback(peripherals));
  }

  private onNativeRestoreStateCallback(peripherals: NativeBLEDevice[]) {
    if (!this._restoreStateIdentifier) return;
    const bleDevices = peripherals.map((peripheral) => convertNativeBleDeviceToBleDevice(peripheral));
    // Before the callback runs, so a disconnect() from inside it already reaches native.
    for (const device of bleDevices) {
      if (!device.isConnected) {
        this._restoredPendingConnects.add(device.id);
      }
    }
    if (this._restoredStateCallback) {
      this._restoredStateCallback(bleDevices);
    } else {
      this._restoredState = bleDevices;
    }
  }

  /**
   * Explicitly initializes BLE on iOS.
   * Call this to trigger the Bluetooth permission dialog at a specific moment
   * when using lazy iOS initialization.
   * No-op on Android.
   */
  public iosLazyInit(): void {
    this.Instance.iosLazyInit();
  }

  /**
   *
   * Registers callback and returns restored peripheral state in it. Not working from 1.7.x upwards for singleton implementation!
   * @deprecated This method is deprecated and will be removed in 2.x, use onRestoredState option in BleNitroManageroptions instead!
   */
  public onRestoredState(callback: RestoreStateCallback) {
    if (!this._restoreStateIdentifier) return;
    if (this._restoredState) {
      callback(this._restoredState);
      this._restoredState = null;
    }
    this._restoredStateCallback = callback;
  }

  /**
   * Converts a 16- oder 32-Bit UUID to a 128-Bit UUID
   *
   * @param uuid 16-, 32- or 128-Bit UUID as string
   * @returns Full 128-Bit UUID
   */
  public static normalizeGattUUID(uuid: string): string {
    const cleanUuid = uuid.toLowerCase();

    // 128-Bit UUID → normalisieren
    if (cleanUuid.length === 36 && cleanUuid.includes("-")) {
      return cleanUuid;
    }

    // GATT-Service UUIDs
    // 16- oder 32-Bit UUID → 128-Bit UUID
    const padded = cleanUuid.padStart(8, "0");
    return `${padded}-0000-1000-8000-00805f9b34fb`;
  }

  public static normalizeGattUUIDs(uuids: string[]): string[] {
    return uuids.map((uuid) => BleNitroManager.normalizeGattUUID(uuid));
  }

  /**
   * Start scanning for Bluetooth devices
   * @param filter Optional scan filter
   * @param callback Callback function called when a device is found
   * @param onError Optional callback called once if the scan cannot start or fails;
   *   scanning has stopped by the time it runs
   * @returns void
   */
  public startScan(
    filter: ScanFilter = {},
    callback: ScanCallback,
    onError?: (error: BleErrorBase) => void,
  ): void {
    if (this._isScanning) {
      return;
    }

    // Create native scan filter with defaults
    const nativeFilter: NativeScanFilter = {
      serviceUUIDs: filter.serviceUUIDs || [],
      rssiThreshold: filter.rssiThreshold ?? -100,
      allowDuplicates: filter.allowDuplicates ?? false,
      androidScanMode: mapAndroidScanModeToNativeAndroidScanMode(filter.androidScanMode ?? AndroidScanMode.Balanced),
    };

    // Create callback wrapper
    const scanCallback: NativeScanCallback = (device: NativeBLEDevice | null, error?: BLENativeError) => {
      if (error && !device) {
        this._isScanning = false;
        onError?.(toBleError(error));
        return;
      }
      device = device!; // eslint-disable-line @typescript-eslint/no-non-null-assertion
      // Convert manufacturer data to Uint8Arrays
      const convertedDevice: BLEDevice = convertNativeBleDeviceToBleDevice(device);
      callback(convertedDevice);
    };

    // Set before the native call: native may report a start failure through
    // scanCallback synchronously, and that must be able to reset the flag.
    this._isScanning = true;
    try {
      this.Instance.startScan(nativeFilter, scanCallback);
    } catch (e) {
      this._isScanning = false;
      throw e;
    }
  }

  /**
   * Stop scanning for Bluetooth devices
   * @returns void
   */
  public stopScan(): void {
    if (!this._isScanning) {
      return;
    }

    this.Instance.stopScan();
    this._isScanning = false;
  }

  /**
   * Check if currently scanning for devices
   * @returns Boolean indicating if currently scanning
   */
  public isScanning(): boolean {
    this._isScanning = this.Instance.isScanning();
    return this._isScanning;
  }

  /**
   * Get all currently connected devices
   * @param services Optional list of service UUIDs to filter by
   * @returns Array of connected devices
   */
  public getConnectedDevices(services?: string[]): BLEDevice[] {
    const devices = this.Instance.getConnectedDevices(services || []);
    // Normalize service UUIDs - manufacturer data already comes as ArrayBuffers
    return devices.map(device => convertNativeBleDeviceToBleDevice(device));
  }

  /**
   * Connect to a Bluetooth device.
   *
   * Calling this on a device that is already connected (including one returned by
   * `getConnectedDevices()`) adopts it: it resolves, makes the device usable for GATT operations,
   * and registers `onDisconnect` (an existing callback is kept when none is passed).
   * @param deviceId ID of the device to connect to
   * @param onDisconnect Optional callback for disconnect events
   * @returns Promise resolving deviceId when connected
   */
  public connect(
    deviceId: string, 
    onDisconnect?: DisconnectEventCallback,
    autoConnectAndroid?: boolean,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        this.endPendingConnect(deviceId);
      };
      this.beginPendingConnect(deviceId);
      try {
        // Always go through native, even when the device is already connected: native connect is the
        // only place that adopts a peripheral the OS holds connected (installing its delegate on iOS)
        // and registers onDisconnect.
        this.Instance.connect(
          deviceId,
          (success: boolean, connectedDeviceId: string, error?: BLENativeError) => {
            settle();
            // Native settled the device's connect, which took over a restored request if there was
            // one. Not on a synchronous throw below: that leaves a restored request alive.
            this._restoredPendingConnects.delete(deviceId);
            if (success) {
              resolve(connectedDeviceId);
            } else {
              reject(toBleErrorOrUnknown(error, 'connect'));
            }
          },
          onDisconnect ? (deviceId: string, interrupted: boolean, error?: BLENativeError) => {
            onDisconnect(deviceId, interrupted, error ? toBleError(error) : undefined);
          } : undefined,
          autoConnectAndroid ?? false,
        );
      } catch (error) {
        settle();
        throw error;
      }
    });
  }

  private beginPendingConnect(deviceId: string): void {
    this._pendingConnects.set(deviceId, (this._pendingConnects.get(deviceId) ?? 0) + 1);
  }

  private endPendingConnect(deviceId: string): void {
    const count = this._pendingConnects.get(deviceId) ?? 0;
    if (count <= 1) {
      this._pendingConnects.delete(deviceId);
    } else {
      this._pendingConnects.set(deviceId, count - 1);
    }
  }

  /**
   * Scans for a device and connects to it
   * @param deviceId ID of the device to connect to
   * @param scanTimeout Optional timeout for the scan in milliseconds (default: 5000ms)
   * @returns Promise resolving deviceId when connected
   */
  public findAndConnect(deviceId: string, options?: { scanTimeout?: number, autoConnectAndroid?: boolean, onDisconnect?: DisconnectEventCallback, onFound?: (device: BLEDevice) => void }): Promise<string> {
    if (this.isConnected(deviceId)) {
      // A peripheral the OS holds connected may not advertise, so connect without scanning.
      return this.connect(deviceId, options?.onDisconnect, options?.autoConnectAndroid);
    }
    if (this._isScanning) {
      this.stopScan();
    }
    return new Promise((resolve, reject) => {
      const scanTimeout = options?.scanTimeout ?? 5000;
      const timeoutScan = setTimeout(() => {
        this.stopScan();
        reject(new BleTimeoutError('Scan', scanTimeout));
      }, scanTimeout);
      this.startScan(undefined, (device) => {
        if (device.id === deviceId) {
          this.stopScan();
          clearTimeout(timeoutScan);
          options?.onFound?.(device);
          this.connect(deviceId, options?.onDisconnect, options?.autoConnectAndroid).then(async (connectedDeviceId) => {
            resolve(connectedDeviceId);
          }).catch((error) => {
            reject(error);
          });
        }
      }, (error) => {
        clearTimeout(timeoutScan);
        reject(error);
      });
    });
  }

  /**
   * Disconnect from a Bluetooth device.
   *
   * Also cancels a `connect()` to this device that is still pending: that connect rejects with
   * `CONNECTION_CANCELLED`. On iOS it also cancels a connect that state restoration reported still
   * pending (`onRestoredState` with `isConnected: false`). Resolves at once for a device that is
   * neither connected nor connecting.
   * @param deviceId ID of the device to disconnect from
   * @returns Promise resolving with devices uuid or mac address when disconnected
   */
  public disconnect(deviceId: string): Promise<string> {
    return new Promise((resolve, reject) => {
      // Already disconnected and no connect pending: nothing to do. Native is skipped here because
      // iOS disconnect() on a known but idle peripheral never calls back. A pending connect is not
      // reported by isConnected() (Android reads the system link, iOS records the peripheral only
      // on didConnect), so it is checked separately, and so is a connect iOS restored still pending.
      if (
        !this.isConnected(deviceId) &&
        !this._pendingConnects.has(deviceId) &&
        !this._restoredPendingConnects.has(deviceId)
      ) {
        resolve(deviceId);
        return;
      }

      this.Instance.disconnect(
        deviceId,
        (success: boolean, error?: BLENativeError) => {
          // The device may have disconnected, or its connect failed, after the check above. Native
          // then reports deviceNotConnected, which keeps the "already disconnected resolves" contract.
          if (success || error?.libraryCode === BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED) {
            // Native cancelled a restored pending connect, or there was none left. On any other
            // error the request may still stand, so a retry still reaches native.
            this._restoredPendingConnects.delete(deviceId);
            resolve(deviceId);
          } else {
            reject(toBleErrorOrUnknown(error, 'disconnect'));
          }
        }
      );
    });
  }

  /**
   * Check if connected to a device
   * @param deviceId ID of the device to check
   * @returns Boolean indicating if device is connected
   */
  public isConnected(deviceId: string): boolean {
    return this.Instance.isConnected(deviceId);
  }

  /**
   * Request a new MTU size
   * @param deviceId ID of the device
   * @param mtu New MTU size, min is 23, max is 517
   * @returns On Android: new MTU size; on iOS: current MTU size as it is handled by iOS itself; on error: -1
   */
  public requestMTU(deviceId: string, mtu: number): number {
    mtu = parseInt(mtu.toString(), 10);
    const deviceMtu = this.Instance.requestMTU(deviceId, mtu);
    return deviceMtu;
  }

  /**
   * Request an Android connection priority for an active connection.
   * @param deviceId ID of the device
   * @param priority Desired Android connection priority
   * @returns On Android: true if the request was successfully initiated (the
   *   priority change itself is applied asynchronously); on iOS, an error, or a
   *   disconnected device: false
   */
  public requestConnectionPriority(
    deviceId: string,
    priority: AndroidConnectionPriority
  ): boolean {
    return this.Instance.requestConnectionPriority(
      deviceId,
      mapAndroidConnectionPriorityToNativeAndroidConnectionPriority(priority)
    );
  }

  /**
   * Read RSSI for a connected device
   * @param deviceId ID of the device
   * @returns Promise resolving to RSSI value
   */
  public readRSSI(deviceId: string): Promise<number> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.readRSSI(
        deviceId,
        (success: boolean, rssi: number, error?: BLENativeError) => {
          if (success) {
            resolve(rssi);
          } else {
            reject(toBleErrorOrUnknown(error, 'readRSSI'));
          }
        }
      );
    });
  }

  /**
   * Discover services for a connected device
   * @param deviceId ID of the device
   * @returns Promise resolving when services are discovered
   */
  public discoverServices(deviceId: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.discoverServices(
        deviceId,
        (success: boolean, error?: BLENativeError) => {
          if (success) {
            resolve(true);
          } else {
            reject(toBleErrorOrUnknown(error, 'discoverServices'));
          }
        }
      );
    });
  }

  /**
   * Get services for a connected device
   * @param deviceId ID of the device
   * @returns Promise resolving to array of service UUIDs
   */
  public async getServices(deviceId: string): Promise<string[]> {
    // discoverServices rejects (rather than resolving false) on any failure,
    // including a disconnected device, so its error propagates as-is.
    await this.discoverServices(deviceId);
    const services = this.Instance.getServices(deviceId);
    return BleNitroManager.normalizeGattUUIDs(services);
  }

  /**
   * Get characteristics for a service
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @returns array of characteristic UUIDs
   */
  public getCharacteristics(
    deviceId: string,
    serviceId: string
  ): string[] {
    if (!this.isConnected(deviceId)) {
      throw deviceNotConnectedError();
    }

    const characteristics = this.Instance.getCharacteristics(
      deviceId,
      BleNitroManager.normalizeGattUUID(serviceId),
    );
    return BleNitroManager.normalizeGattUUIDs(characteristics);
  }

  /**
   * Get services and characteristics for a connected device.
   * Uses a native method that waits for both service and characteristic
   * discovery to complete before reading, avoiding the CoreBluetooth race
   * where didDiscoverServices may not re-fire for cached services.
   * @param deviceId ID of the device
   * @returns Promise resolving to array of service and characteristic UUIDs
   * @see getServices
   * @see getCharacteristics
   */
  public async getServicesWithCharacteristics(
    deviceId: string
  ): Promise<{ uuid: string; characteristics: string[] }[]> {
    await this._discoverServicesWithCharacteristics(deviceId);

    const services = this.Instance.getServices(deviceId);
    return BleNitroManager.normalizeGattUUIDs(services).map((service) => ({
      uuid: service,
      characteristics: this.getCharacteristics(deviceId, service),
    }));
  }

  private static readonly DISCOVERY_TIMEOUT_MS = 30_000;

  private _discoverServicesWithCharacteristics(
    deviceId: string
  ): Promise<void> {
    const inner = new Promise<void>((resolve, reject) => {
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }
      this.Instance.discoverServicesWithCharacteristics(
        deviceId,
        (success: boolean, error?: BLENativeError) => {
          if (success) {
            resolve();
          } else {
            reject(toBleErrorOrUnknown(error, 'discoverServicesWithCharacteristics'));
          }
        }
      );
    });
    return withTimeout(
      inner,
      BleNitroManager.DISCOVERY_TIMEOUT_MS,
      'discoverServicesWithCharacteristics'
    );
  }

  /**
   * Read a characteristic value
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @param characteristicId ID of the characteristic
   * @returns Promise resolving to the characteristic data as ByteArray
   */
  public readCharacteristic(
    deviceId: string,
    serviceId: string,
    characteristicId: string
  ): Promise<ByteArray> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.readCharacteristic(
        deviceId,
        BleNitroManager.normalizeGattUUID(serviceId),
        BleNitroManager.normalizeGattUUID(characteristicId),
        (success: boolean, data: ArrayBuffer, error?: BLENativeError) => {
          if (success) {
            resolve(arrayBufferToByteArray(data));
          } else {
            reject(toBleErrorOrUnknown(error, 'readCharacteristic'));
          }
        }
      );
    });
  }

  /**
   * Write a value to a characteristic
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @param characteristicId ID of the characteristic
   * @param data Data to write as ByteArray (number[])
   * @param withResponse Whether to wait for response
   * @returns Promise resolving with response data (empty ByteArray when withResponse=false)
   */
  public writeCharacteristic(
    deviceId: string,
    serviceId: string,
    characteristicId: string,
    data: ByteArray,
    withResponse: boolean = true
  ): Promise<ByteArray> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.writeCharacteristic(
        deviceId,
        BleNitroManager.normalizeGattUUID(serviceId),
        BleNitroManager.normalizeGattUUID(characteristicId),
        byteArrayToArrayBuffer(data),
        withResponse,
        (success: boolean, responseData: ArrayBuffer, error?: BLENativeError) => {
          if (success) {
            // Convert ArrayBuffer response to ByteArray
            const responseByteArray = arrayBufferToByteArray(responseData);
            resolve(responseByteArray);
          } else {
            reject(toBleErrorOrUnknown(error, 'writeCharacteristic'));
          }
        }
      );
    });
  }

  /**
   * Subscribe to characteristic notifications
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @param characteristicId ID of the characteristic
   * @param callback Callback function called when notification is received
   * @returns Promise resolving to AsyncSubscription when subscription is established
   */
  public async subscribeToCharacteristic(
    deviceId: string,
    serviceId: string,
    characteristicId: string,
    callback: CharacteristicUpdateCallback
  ): Promise<AsyncSubscription> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.subscribeToCharacteristic(
        deviceId,
        BleNitroManager.normalizeGattUUID(serviceId),
        BleNitroManager.normalizeGattUUID(characteristicId),
        (charId: string, data: ArrayBuffer) => {
          callback(charId, arrayBufferToByteArray(data));
        },
        (success: boolean, error?: BLENativeError) => {
          if (!success) {
            reject(toBleErrorOrUnknown(error, 'subscribeToCharacteristic'));
            return;
          }

          const sub: AsyncSubscription = {
            remove: async () => {
              await this.unsubscribeFromCharacteristic(
                deviceId,
                serviceId,
                characteristicId
              ).catch(() => {});
            }
          };

          resolve(sub);
        }
      );
    });
  }

  /**
   * Unsubscribe from characteristic notifications
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @param characteristicId ID of the characteristic
   * @returns Promise resolving when unsubscription is complete
   */
  public unsubscribeFromCharacteristic(
    deviceId: string,
    serviceId: string,
    characteristicId: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      // Check if connected first
      if (!this.isConnected(deviceId)) {
        reject(deviceNotConnectedError());
        return;
      }

      this.Instance.unsubscribeFromCharacteristic(
        deviceId,
        BleNitroManager.normalizeGattUUID(serviceId),
        BleNitroManager.normalizeGattUUID(characteristicId),
        (success: boolean, error?: BLENativeError) => {
          if (success) {
            resolve();
          } else {
            reject(toBleErrorOrUnknown(error, 'unsubscribeFromCharacteristic'));
          }
        }
      );
    });
  }

  /**
   * Check if currently subscribed to a characteristic's notifications
   * @param deviceId ID of the device
   * @param serviceId ID of the service
   * @param characteristicId ID of the characteristic
   * @returns Boolean indicating if subscribed to notifications
   */
  public isSubscribedToCharacteristic(
    deviceId: string,
    serviceId: string,
    characteristicId: string
  ): boolean {
    // No isConnected guard — both native implementations already return false
    // for disconnected devices, and an extra check would introduce a TOCTOU race.
    return this.Instance.isSubscribedToCharacteristic(
      deviceId,
      BleNitroManager.normalizeGattUUID(serviceId),
      BleNitroManager.normalizeGattUUID(characteristicId)
    );
  }

  /**
   * Check if Bluetooth is enabled
   * @returns returns Boolean according to Bluetooth state
   */
  public isBluetoothEnabled(): boolean {
    return this.state() === BLEState.PoweredOn;
  }

  /**
   * Request to enable Bluetooth (Android only)
   * @returns Promise resolving when Bluetooth is enabled
   */
  public requestBluetoothEnable(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.Instance.requestBluetoothEnable(
        (success: boolean, error?: BLENativeError) => {
          if (success) {
            resolve(true);
          } else {
            reject(toBleErrorOrUnknown(error, 'requestBluetoothEnable'));
          }
        }
      );
    });
  }

  /**
   * Get the current Bluetooth state
   * @returns Bluetooth state
   * @see BLEState
   */
  public state(): BLEState {
    return mapNativeBLEStateToBLEState(this.Instance.state());
  }

  /**
   * Subscribe to Bluetooth state changes
   * @param callback Callback function called when state changes
   * @param emitInitial Whether to emit initial state callback
   * @returns Subscription
   * @see BLEState
   */
  public subscribeToStateChange(callback: (state: BLEState) => void, emitInitial = false): Subscription {
      if (emitInitial) {
        const state = this.state();
        callback(state);
      }

      this.Instance.subscribeToStateChange((nativeState: NativeBLEState) => {
        callback(mapNativeBLEStateToBLEState(nativeState));
      });

      return {
        remove: () => {
          this.Instance.unsubscribeFromStateChange();
        },
      };
  }

  /**
   * Open Bluetooth settings
   * @returns Promise resolving when settings are opened
   */
  public openSettings(): Promise<void> {
    return this.Instance.openSettings();
  }
}
