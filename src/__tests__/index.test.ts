// Mock the native module import
const mockNativeInstance = {
  setRestoreStateCallback: jest.fn(),
  startScan: jest.fn(),
  stopScan: jest.fn(),
  isScanning: jest.fn(),
  connect: jest.fn(),
  disconnect: jest.fn(),
  isConnected: jest.fn(),
  requestMTU: jest.fn(),
  requestConnectionPriority: jest.fn(),
  readRSSI: jest.fn(),
  discoverServices: jest.fn(),
  discoverServicesWithCharacteristics: jest.fn(),
  getServices: jest.fn(),
  getCharacteristics: jest.fn(),
  readCharacteristic: jest.fn(),
  writeCharacteristic: jest.fn(),
  subscribeToCharacteristic: jest.fn(),
  unsubscribeFromCharacteristic: jest.fn(),
  isSubscribedToCharacteristic: jest.fn(),
  getConnectedDevices: jest.fn(),
  requestBluetoothEnable: jest.fn(),
  state: jest.fn(),
  subscribeToStateChange: jest.fn(),
  unsubscribeFromStateChange: jest.fn(),
  openSettings: jest.fn(),
  restoreStateIdentifier: null,
};

jest.mock('../specs/NativeBleNitro', () => ({
  __esModule: true,
  default: mockNativeInstance,
  BLEState: {
    Unknown: 0,
    Resetting: 1,
    Unsupported: 2,
    Unauthorized: 3,
    PoweredOff: 4,
    PoweredOn: 5
  },
  AndroidScanMode: {
    LowLatency: 0,
    Balanced: 1,
    LowPower: 2,
    Opportunistic: 3
  },
  AndroidConnectionPriority: {
    Balanced: 0,
    High: 1,
    LowPower: 2,
  },
}));

jest.mock('../specs/NativeBleNitroFactory', () => ({
  __esModule: true,
  default: {
    create: jest.fn(() => mockNativeInstance),
  },
}));

import { AndroidConnectionPriority, BleNitro, BleNitroManager, BlePlatformError, BleNitroError, BleTimeoutError, BleNitroLibraryErrorCode, BLE_NITRO_LIBRARY_DOMAIN, type BLEDevice, type BLENativeError } from '../index';
import BleNitroNativeFactory from '../specs/NativeBleNitroFactory';
import type { BLEDevice as NativeBLEDevice } from '../specs/NativeBleNitro';

// Get reference to the mocked module
const mockNative = mockNativeInstance;

// Get BLE instance
const BleManager = BleNitro.instance();

// Build native error payloads the way the native helpers do: platform errors
// pass domain/code through and leave libraryCode unset, library errors set it.
const platformError = (domain: string, code: number, message: string): BLENativeError =>
  ({ domain, code, message });
const libraryError = (code: BleNitroLibraryErrorCode, message: string): BLENativeError =>
  ({ domain: BLE_NITRO_LIBRARY_DOMAIN, code, message, libraryCode: code });

describe('BleNitro', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('startScan calls native with correct parameters', async () => {
    mockNative.startScan.mockImplementation((filter, callback) => { // eslint-disable-line @typescript-eslint/no-unused-vars
      // Just call the callback to simulate finding a device
    });

    const scanCallback = jest.fn();
    BleManager.startScan({ serviceUUIDs: ['test'] }, scanCallback);

    expect(mockNative.startScan).toHaveBeenCalledWith(
      {
        serviceUUIDs: ['test'],
        rssiThreshold: -100,
        allowDuplicates: false,
        androidScanMode: 1, // AndroidScanMode.Balanced (default)
      },
      expect.any(Function)
    );
  });

  test('startScan exposes converted service data to the callback', async () => {
    // Reset any scanning state left over from previous tests
    mockNative.stopScan.mockImplementation(() => true);
    BleManager.stopScan();

    const nativeDevice = {
      id: 'device-1',
      name: 'Treadmill',
      rssi: -50,
      manufacturerData: { companyIdentifiers: [] },
      serviceData: {
        services: [
          {
            uuid: '1826',
            data: new Uint8Array([0x01, 0x02, 0x03]).buffer,
          },
        ],
      },
      serviceUUIDs: ['1826'],
      isConnectable: true,
      isConnected: false,
    };

    mockNative.startScan.mockImplementation((filter, callback) => { // eslint-disable-line @typescript-eslint/no-unused-vars
      callback(nativeDevice);
    });

    const scanCallback = jest.fn();
    BleManager.startScan({}, scanCallback);

    expect(scanCallback).toHaveBeenCalledTimes(1);
    const device = scanCallback.mock.calls[0][0];
    expect(device.serviceData.services).toHaveLength(1);
    expect(device.serviceData.services[0].uuid).toBe('00001826-0000-1000-8000-00805f9b34fb');
    expect(device.serviceData.services[0].data).toEqual([0x01, 0x02, 0x03]);
  });

  test('stopScan calls native and resolves', async () => {
    // First start a scan to set _isScanning to true
    mockNative.startScan.mockImplementation((filter, callback) => { // eslint-disable-line @typescript-eslint/no-unused-vars
      // Just start scanning
    });
    
    const scanCallback = jest.fn();
    BleManager.startScan({ serviceUUIDs: ['test'] }, scanCallback);

    // Now stop the scan
    mockNative.stopScan.mockImplementation(() => true);

    BleManager.stopScan();
    
    expect(mockNative.stopScan).toHaveBeenCalled();
  });

  test('connect calls native and resolves with device id', async () => {
    const deviceId = 'test-device';
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });

    const result = await BleManager.connect(deviceId);

    expect(mockNative.connect).toHaveBeenCalledWith(deviceId, expect.any(Function), undefined, false);
    expect(result).toBe(deviceId);
  });

  test('connect keeps positional autoConnectAndroid compatibility', async () => {
    const deviceId = 'test-device-autoconnect';
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });

    const result = await BleManager.connect(deviceId, undefined, true);

    expect(mockNative.connect).toHaveBeenCalledWith(deviceId, expect.any(Function), undefined, true);
    expect(result).toBe(deviceId);
  });

  describe('on a device that is already connected', () => {
    beforeEach(() => {
      mockNative.isConnected.mockReturnValue(true);
    });

    afterEach(() => {
      mockNative.isConnected.mockReset();
      mockNative.connect.mockReset();
    });

    test('connect still calls native connect and resolves with its result', async () => {
      mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void) => {
        callback(true, id, undefined);
      });

      const result = await BleManager.connect('device-already-connected');

      expect(mockNative.connect).toHaveBeenCalledTimes(1);
      expect(mockNative.connect).toHaveBeenCalledWith('device-already-connected', expect.any(Function), undefined, false);
      expect(result).toBe('device-already-connected');
    });

    test('connect rejects when native adoption fails', async () => {
      mockNative.connect.mockImplementation((_id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void) => {
        callback(false, '', libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_FOUND, 'Peripheral not found'));
      });

      const rejection = await BleManager.connect('device-already-connected').catch(e => e);

      expect(rejection).toBeInstanceOf(BleNitroError);
    });

    test('connect registers onDisconnect with native', async () => {
      let nativeDisconnect: ((deviceId: string, interrupted: boolean, error?: BLENativeError) => void) | undefined;
      mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
        nativeDisconnect = disconnectCallback;
        callback(true, id, undefined);
      });
      const onDisconnect = jest.fn();

      await BleManager.connect('device-already-connected', onDisconnect);

      expect(nativeDisconnect).toEqual(expect.any(Function));
      nativeDisconnect?.('device-already-connected', true, platformError('CBErrorDomain', 6, 'The connection has timed out unexpectedly.'));
      expect(onDisconnect).toHaveBeenCalledTimes(1);
      const [deviceId, interrupted, error] = onDisconnect.mock.calls[0];
      expect(deviceId).toBe('device-already-connected');
      expect(interrupted).toBe(true);
      expect(error).toBeInstanceOf(BlePlatformError);
      expect(error).toMatchObject(platformError('CBErrorDomain', 6, 'The connection has timed out unexpectedly.'));
    });

    test('findAndConnect connects through native without scanning', async () => {
      let nativeDisconnect: ((deviceId: string, interrupted: boolean, error?: BLENativeError) => void) | undefined;
      mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
        nativeDisconnect = disconnectCallback;
        callback(true, id, undefined);
      });
      const onDisconnect = jest.fn();

      const result = await BleManager.findAndConnect('device-already-connected', { onDisconnect, autoConnectAndroid: true });

      expect(result).toBe('device-already-connected');
      expect(mockNative.startScan).not.toHaveBeenCalled();
      expect(mockNative.connect).toHaveBeenCalledWith('device-already-connected', expect.any(Function), expect.any(Function), true);
      nativeDisconnect?.('device-already-connected', false);
      expect(onDisconnect).toHaveBeenCalledWith('device-already-connected', false, undefined);
    });
  });

  test('requestConnectionPriority delegates to native with mapped priority', () => {
    mockNative.requestConnectionPriority.mockReturnValueOnce(true);

    const result = BleManager.requestConnectionPriority(
      'test-device-priority',
      AndroidConnectionPriority.High
    );

    expect(mockNative.requestConnectionPriority).toHaveBeenCalledWith('test-device-priority', 1);
    expect(result).toBe(true);
  });

  test('connect rejects on error', async () => {
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(false, '', platformError('CBErrorDomain', 14, 'Connection failed'));
    });

    await expect(BleManager.connect('test')).rejects.toThrow('Connection failed');
  });

  test('connect rejects with BlePlatformError carrying platform domain and code', async () => {
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void) => {
      callback(false, '', platformError('CBErrorDomain', 14, 'Peer removed pairing information'));
    });

    const rejection = await BleManager.connect('test').catch(e => e);
    expect(rejection).toBeInstanceOf(BlePlatformError);
    expect(rejection).toMatchObject(platformError('CBErrorDomain', 14, 'Peer removed pairing information'));
    expect(rejection).not.toBeInstanceOf(BleNitroError); // platform error, not a library one
  });

  test('readCharacteristic rejects with BlePlatformError carrying Android GATT operation status', async () => {
    mockNative.isConnected.mockImplementation((id: string) => id === 'device-gatt-fail');

    mockNative.readCharacteristic.mockImplementation((_device: string, _service: string, _char: string, callback: (success: boolean, data: ArrayBuffer, error?: BLENativeError) => void) => {
      callback(false, new ArrayBuffer(0), platformError('android.bluetoothGatt.operation', 8, 'Read failed with status: 8'));
    });

    const rejection = await BleManager.readCharacteristic('device-gatt-fail', 'service', 'char').catch(e => e);
    expect(rejection).toBeInstanceOf(BlePlatformError);
    expect(rejection).toMatchObject(platformError('android.bluetoothGatt.operation', 8, 'Read failed with status: 8'));
  });

  test('disconnect rejects with BleNitroError carrying library code', async () => {
    mockNative.isConnected.mockReturnValue(true);
    mockNative.disconnect.mockImplementation((_id: string, callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, 'Disconnect error: boom'));
    });

    const rejection = await BleManager.disconnect('device-lib-fail').catch(e => e);
    expect(rejection).toBeInstanceOf(BleNitroError);
    expect(rejection).not.toBeInstanceOf(BlePlatformError); // libraryCode routes it away from the platform class
    // BleNitroError exposes the library code as its own `code`, not as libraryCode
    expect(rejection).toMatchObject({ domain: BLE_NITRO_LIBRARY_DOMAIN, code: BleNitroLibraryErrorCode.NATIVE_EXCEPTION, message: 'Disconnect error: boom' });
    mockNative.isConnected.mockReset();
  });

  test('startScan onError receives BlePlatformError with scan domain', () => {
    mockNative.stopScan.mockImplementation(() => true);
    BleManager.stopScan();

    mockNative.startScan.mockImplementation((_filter, callback) => {
      callback(null, platformError('android.bluetoothLe.scan', 2, 'App registration failed'));
    });

    const onError = jest.fn();
    BleManager.startScan({}, jest.fn(), onError);

    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0][0];
    expect(error).toBeInstanceOf(BlePlatformError);
    expect(error).toMatchObject(platformError('android.bluetoothLe.scan', 2, 'App registration failed'));
  });

  test('isBluetoothEnabled calls native', () => {
    mockNative.state.mockReturnValue(5); // PoweredOn

    const result = BleManager.isBluetoothEnabled();
    
    expect(mockNative.state).toHaveBeenCalled();
    expect(result).toBe(true);
  });

  test('writeCharacteristic requires connected device', async () => {
    const data = [1, 2, 3];
    await expect(
      BleManager.writeCharacteristic('device', 'service', 'char', data)
    ).rejects.toThrow('Device not connected');
  });

  test('writeCharacteristic without response returns empty array', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-write');

    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-write';
    });

    // Mock writeCharacteristic with new signature (success, responseData, error)
    mockNative.writeCharacteristic.mockImplementation((_deviceId: string, _serviceId: string, _charId: string, _data: ArrayBuffer, withResponse: boolean, callback: (success: boolean, responseData: ArrayBuffer, error?: BLENativeError) => void) => {
      // For withResponse=false, return empty ArrayBuffer
      const emptyBuffer = new ArrayBuffer(0);
      callback(true, emptyBuffer, undefined);
    });

    const data = [1, 2, 3];
    const result = await BleManager.writeCharacteristic('device-write', 'service', 'char', data, false);

    expect(mockNative.writeCharacteristic).toHaveBeenCalledWith(
      'device-write',
      '0service-0000-1000-8000-00805f9b34fb',
      '0000char-0000-1000-8000-00805f9b34fb',
      expect.any(ArrayBuffer),
      false,
      expect.any(Function)
    );
    expect(result).toEqual([]); // Empty ByteArray for no response
  });

  test('writeCharacteristic with response returns response data', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-write-resp');

    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-write-resp';
    });

    // Mock writeCharacteristic to return response data
    mockNative.writeCharacteristic.mockImplementation((_deviceId: string, _serviceId: string, _charId: string, _data: ArrayBuffer, withResponse: boolean, callback: (success: boolean, responseData: ArrayBuffer, error?: BLENativeError) => void) => {
      // For withResponse=true, return some response data
      const responseData = new Uint8Array([0xAA, 0xBB, 0xCC]).buffer;
      callback(true, responseData, undefined);
    });

    const data = [1, 2, 3];
    const result = await BleManager.writeCharacteristic('device-write-resp', 'service', 'char', data, true);

    expect(mockNative.writeCharacteristic).toHaveBeenCalledWith(
      'device-write-resp',
      '0service-0000-1000-8000-00805f9b34fb',
      '0000char-0000-1000-8000-00805f9b34fb',
      expect.any(ArrayBuffer),
      true,
      expect.any(Function)
    );
    expect(result).toEqual([0xAA, 0xBB, 0xCC]); // Response data as ByteArray
  });

  test('getServicesWithCharacteristics discovers and returns services with characteristics', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-svc');

    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-svc';
    });

    // Mock discoverServicesWithCharacteristics
    mockNative.discoverServicesWithCharacteristics.mockImplementation((_deviceId: string, callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(true, undefined);
    });

    // Mock getServices to return service UUIDs
    mockNative.getServices.mockReturnValue(['0000180a-0000-1000-8000-00805f9b34fb', '0000180f-0000-1000-8000-00805f9b34fb']);

    // Mock getCharacteristics per service
    mockNative.getCharacteristics.mockImplementation((_deviceId: string, serviceId: string) => {
      if (serviceId === '0000180a-0000-1000-8000-00805f9b34fb') {
        return ['00002a29-0000-1000-8000-00805f9b34fb'];
      }
      return ['00002a19-0000-1000-8000-00805f9b34fb'];
    });

    const result = await BleManager.getServicesWithCharacteristics('device-svc');

    expect(mockNative.discoverServicesWithCharacteristics).toHaveBeenCalledWith(
      'device-svc',
      expect.any(Function)
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toHaveProperty('uuid');
    expect(result[0]).toHaveProperty('characteristics');
    expect(result[0].characteristics.length).toBeGreaterThan(0);
  });

  test('getServicesWithCharacteristics rejects on discovery failure', async () => {
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-svc-fail');

    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-svc-fail';
    });

    mockNative.discoverServicesWithCharacteristics.mockImplementation((_deviceId: string, callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(false, libraryError(BleNitroLibraryErrorCode.DISCONNECTED_DURING_OPERATION, 'Discovery failed'));
    });

    await expect(BleManager.getServicesWithCharacteristics('device-svc-fail')).rejects.toThrow('Discovery failed');
  });

  test('getServicesWithCharacteristics rejects when not connected', async () => {
    mockNative.isConnected.mockReturnValue(false);

    await expect(BleManager.getServicesWithCharacteristics('unknown-device')).rejects.toThrow('Device not connected');
  });

  test('getServicesWithCharacteristics rejects with BleTimeoutError on timeout', async () => {
    jest.useFakeTimers();

    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-timeout');

    mockNative.isConnected.mockImplementation((id: string) => id === 'device-timeout');

    // Mock that NEVER calls its callback — simulates hung native discovery
    mockNative.discoverServicesWithCharacteristics.mockImplementation(() => {});

    const promise = BleManager.getServicesWithCharacteristics('device-timeout');

    jest.advanceTimersByTime(30_000);

    await expect(promise).rejects.toThrow('timed out after 30000ms');
    await expect(promise).rejects.toBeInstanceOf(BleTimeoutError);
    await expect(promise).rejects.toMatchObject({ domain: BLE_NITRO_LIBRARY_DOMAIN, code: BleNitroLibraryErrorCode.TIMEOUT });

    jest.useRealTimers();
  });

  test('readCharacteristic works after connection', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device');
    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device';
    });

    // Then read
    mockNative.readCharacteristic.mockImplementation((_device: string, _service: string, _char: string, callback: (success: boolean, data: ArrayBuffer, error?: BLENativeError) => void) => {
      const testData = new Uint8Array([85]);
      callback(true, testData.buffer, undefined);
    });

    const result = await BleManager.readCharacteristic('device', 'service', 'char');

    // UUIDs should be normalized in the call
    expect(mockNative.readCharacteristic).toHaveBeenCalledWith(
      'device',
      '0service-0000-1000-8000-00805f9b34fb',  // 'service' padded to 8 chars
      '0000char-0000-1000-8000-00805f9b34fb',  // 'char' padded to 8 chars
      expect.any(Function)
    );

    // Result should be number array (ByteArray)
    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual([85]);
  });

  test('disconnect calls native', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device');

    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device';
    });

    // Then disconnect
    mockNative.disconnect.mockImplementation((_id: string, callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(true, undefined);
    });

    const result = await BleManager.disconnect('device');

    expect(mockNative.disconnect).toHaveBeenCalledWith('device', expect.any(Function));
    expect(result).toBe('device');
  });

  describe('disconnect on a device that is not connected', () => {
    type ConnectCallback = (success: boolean, deviceId: string, error?: BLENativeError) => void;
    type DisconnectCallback = (success: boolean, error?: BLENativeError) => void;

    // Native connect that stays pending until the test settles it.
    let pendingConnect: ConnectCallback | undefined;
    // Later tests in this file rely on mock implementations set by earlier ones; put them back.
    let saved: { isConnected?: (...args: never[]) => unknown, connect?: (...args: never[]) => unknown, disconnect?: (...args: never[]) => unknown } = {};

    beforeEach(() => {
      saved = {
        isConnected: mockNative.isConnected.getMockImplementation(),
        connect: mockNative.connect.getMockImplementation(),
        disconnect: mockNative.disconnect.getMockImplementation(),
      };
      pendingConnect = undefined;
      mockNative.isConnected.mockImplementation(() => false);
      mockNative.connect.mockImplementation((_id: string, callback: ConnectCallback) => {
        pendingConnect = callback;
      });
    });

    afterEach(() => {
      mockNative.isConnected.mockReset().mockImplementation(saved.isConnected);
      mockNative.connect.mockReset().mockImplementation(saved.connect);
      mockNative.disconnect.mockReset().mockImplementation(saved.disconnect);
    });

    test('resolves without calling native when no connect is pending', async () => {
      const result = await BleManager.disconnect('device-idle');

      expect(result).toBe('device-idle');
      expect(mockNative.disconnect).not.toHaveBeenCalled();
    });

    test('calls native to cancel a pending connect', async () => {
      mockNative.disconnect.mockImplementation((id: string, callback: DisconnectCallback) => {
        // Native rejects the pending connect, then settles disconnect.
        pendingConnect?.(false, '', libraryError(BleNitroLibraryErrorCode.CONNECTION_CANCELLED, 'Connection cancelled'));
        callback(true, undefined);
      });

      const connecting = BleManager.connect('device-connecting').catch(e => e);
      const result = await BleManager.disconnect('device-connecting');

      expect(mockNative.disconnect).toHaveBeenCalledWith('device-connecting', expect.any(Function));
      expect(result).toBe('device-connecting');
      const rejection = await connecting;
      expect(rejection).toBeInstanceOf(BleNitroError);
      expect(rejection).toMatchObject({ code: BleNitroLibraryErrorCode.CONNECTION_CANCELLED });
    });

    test('resolves when native reports deviceNotConnected', async () => {
      mockNative.disconnect.mockImplementation((_id: string, callback: DisconnectCallback) => {
        callback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, 'Device not connected'));
      });

      BleManager.connect('device-raced').catch(() => {});
      const result = await BleManager.disconnect('device-raced');

      expect(mockNative.disconnect).toHaveBeenCalledTimes(1);
      expect(result).toBe('device-raced');
      pendingConnect?.(false, '', libraryError(BleNitroLibraryErrorCode.UNKNOWN, 'Connection failed'));
    });

    test('rejects on other native errors', async () => {
      mockNative.disconnect.mockImplementation((_id: string, callback: DisconnectCallback) => {
        callback(false, libraryError(BleNitroLibraryErrorCode.NATIVE_EXCEPTION, 'Disconnect error: boom'));
      });

      BleManager.connect('device-disconnect-fails').catch(() => {});
      const rejection = await BleManager.disconnect('device-disconnect-fails').catch(e => e);

      expect(rejection).toBeInstanceOf(BleNitroError);
      expect(rejection).toMatchObject({ code: BleNitroLibraryErrorCode.NATIVE_EXCEPTION, message: 'Disconnect error: boom' });
      pendingConnect?.(false, '', libraryError(BleNitroLibraryErrorCode.UNKNOWN, 'Connection failed'));
    });

    test.each([
      ['resolves', true],
      ['rejects', false],
    ])('a connect that %s is no longer pending', async (_label, success) => {
      const connecting = BleManager.connect('device-settled').catch(() => undefined);
      pendingConnect?.(success, success ? 'device-settled' : '', success ? undefined : libraryError(BleNitroLibraryErrorCode.UNKNOWN, 'Connection failed'));
      await connecting;

      const result = await BleManager.disconnect('device-settled');

      expect(result).toBe('device-settled');
      expect(mockNative.disconnect).not.toHaveBeenCalled();
    });

    test('a device stays pending until every joined connect settles', async () => {
      const callbacks: ConnectCallback[] = [];
      mockNative.connect.mockImplementation((_id: string, callback: ConnectCallback) => {
        callbacks.push(callback);
      });
      mockNative.disconnect.mockImplementation((_id: string, callback: DisconnectCallback) => {
        callback(true, undefined);
      });

      const first = BleManager.connect('device-joined');
      const second = BleManager.connect('device-joined');
      callbacks[0]?.(true, 'device-joined');
      await first;

      await BleManager.disconnect('device-joined');
      expect(mockNative.disconnect).toHaveBeenCalledTimes(1);

      callbacks[1]?.(true, 'device-joined');
      await second;
      mockNative.disconnect.mockClear();

      await BleManager.disconnect('device-joined');
      expect(mockNative.disconnect).not.toHaveBeenCalled();
    });

    test('a connect that throws synchronously is no longer pending', async () => {
      mockNative.connect.mockImplementation(() => {
        throw new Error('native threw');
      });

      await expect(BleManager.connect('device-throws')).rejects.toThrow('native threw');
      await BleManager.disconnect('device-throws');

      expect(mockNative.disconnect).not.toHaveBeenCalled();
    });
  });

  test('subscribeToCharacteristic calls callback', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device');

    // Mock subscription - now uses completion callback (async)
    mockNative.subscribeToCharacteristic.mockImplementation((_device: string, _service: string, _char: string, updateCallback: (charId: string, data: ArrayBuffer) => void, completionCallback: (success: boolean, error?: BLENativeError) => void) => {
      // Simulate notification
      const testData = new Uint8Array([1, 2, 3]);
      updateCallback('char-id', testData.buffer);
      // Call completion callback to signal subscription is established
      completionCallback(true, undefined);
    });

    const notificationCallback = jest.fn();
    const subscription = await BleManager.subscribeToCharacteristic('device', 'service', 'char', notificationCallback);

    expect(mockNative.subscribeToCharacteristic).toHaveBeenCalled();
    expect(notificationCallback).toHaveBeenCalledWith('char-id', [1, 2, 3]);

    // Verify subscription object
    expect(subscription).toHaveProperty('remove');
    expect(typeof subscription.remove).toBe('function');
  });

  test('connect with disconnect event callback', async () => {
    const deviceId = 'test-device-2'; // Use different device ID to avoid state conflicts
    const onDisconnect = jest.fn();

    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
      // Simulate a disconnect event later
      if (disconnectCallback) {
        setTimeout(() => {
          disconnectCallback(id, true, platformError('android.bluetoothGatt.connection', 8, 'Connection lost')); // interrupted = true
        }, 10);
      }
    });

    const result = await BleManager.connect(deviceId, onDisconnect);

    expect(mockNative.connect).toHaveBeenCalledWith(deviceId, expect.any(Function), expect.any(Function), false);
    expect(result).toBe(deviceId);

    // Wait for disconnect callback
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onDisconnect).toHaveBeenCalledWith(deviceId, true, expect.any(BlePlatformError));
    const disconnectError = onDisconnect.mock.calls[0][2];
    expect(disconnectError).toMatchObject(platformError('android.bluetoothGatt.connection', 8, 'Connection lost'));
  });

  test('isSubscribedToCharacteristic delegates to native with normalized UUIDs', () => {
    mockNative.isSubscribedToCharacteristic.mockReturnValueOnce(true);

    const result = BleManager.isSubscribedToCharacteristic('device', 'service', 'char');

    expect(result).toBe(true);
    expect(mockNative.isSubscribedToCharacteristic).toHaveBeenCalledWith(
      'device',
      '0service-0000-1000-8000-00805f9b34fb',
      '0000char-0000-1000-8000-00805f9b34fb'
    );
  });

  test('isSubscribedToCharacteristic returns false when not subscribed', () => {
    mockNative.isSubscribedToCharacteristic.mockReturnValueOnce(false);

    const result = BleManager.isSubscribedToCharacteristic('device', 'service', 'char');

    expect(result).toBe(false);
  });

  test('isSubscribedToCharacteristic delegates to native for unknown devices', () => {
    // Native layer handles unknown/disconnected devices by returning false
    mockNative.isSubscribedToCharacteristic.mockReturnValueOnce(false);

    const result = BleManager.isSubscribedToCharacteristic('unknown-device', 'service', 'char');

    expect(result).toBe(false);
    expect(mockNative.isSubscribedToCharacteristic).toHaveBeenCalled();
  });

  test('isSubscribedToCharacteristic propagates native exception', () => {
    mockNative.isSubscribedToCharacteristic.mockImplementationOnce(() => {
      throw new Error('Native error');
    });

    expect(() =>
      BleManager.isSubscribedToCharacteristic('device', 'service', 'char')
    ).toThrow('Native error');
  });

  test('readRSSI requires connected device', async () => {
    await expect(
      BleManager.readRSSI('device-not-connected')
    ).rejects.toThrow('Device not connected');
  });

  test('readRSSI works after connection', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-rssi');
    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-rssi';
    });

    // Mock readRSSI with new signature (success, rssi, error)
    mockNative.readRSSI.mockImplementation((_deviceId: string, callback: (success: boolean, rssi: number, error?: BLENativeError) => void) => {
      callback(true, -65, undefined); // Mock RSSI value of -65 dBm
    });

    const rssi = await BleManager.readRSSI('device-rssi');

    expect(mockNative.readRSSI).toHaveBeenCalledWith(
      'device-rssi',
      expect.any(Function)
    );
    expect(rssi).toBe(-65);
  });

  test('readRSSI handles failure', async () => {
    // First connect
    mockNative.connect.mockImplementation((id: string, callback: (success: boolean, deviceId: string, error?: BLENativeError) => void, _disconnectCallback?: (deviceId: string, interrupted: boolean, error?: BLENativeError) => void) => {
      callback(true, id, undefined);
    });
    await BleManager.connect('device-rssi-fail');
    mockNative.isConnected.mockImplementation((id: string) => {
      return id === 'device-rssi-fail';
    });

    // Mock readRSSI failure
    mockNative.readRSSI.mockImplementation((_deviceId: string, callback: (success: boolean, rssi: number, error?: BLENativeError) => void) => {
      callback(false, 0, platformError('android.bluetoothGatt.operation', 133, 'RSSI read failed'));
    });

    await expect(BleManager.readRSSI('device-rssi-fail')).rejects.toThrow('RSSI read failed');

    expect(mockNative.readRSSI).toHaveBeenCalledWith(
      'device-rssi-fail',
      expect.any(Function)
    );
  });

  describe('JS guard clauses', () => {
    const guarded: { label: string, invoke: () => Promise<unknown> }[] = [
      { label: 'readRSSI', invoke: () => BleManager.readRSSI('device-offline') },
      { label: 'discoverServices', invoke: () => BleManager.discoverServices('device-offline') },
      { label: 'getServices', invoke: () => BleManager.getServices('device-offline') },
      { label: 'getServicesWithCharacteristics', invoke: () => BleManager.getServicesWithCharacteristics('device-offline') },
      { label: 'readCharacteristic', invoke: () => BleManager.readCharacteristic('device-offline', 'service', 'char') },
      { label: 'writeCharacteristic', invoke: () => BleManager.writeCharacteristic('device-offline', 'service', 'char', [0x01]) },
      { label: 'subscribeToCharacteristic', invoke: () => BleManager.subscribeToCharacteristic('device-offline', 'service', 'char', jest.fn()) },
      { label: 'unsubscribeFromCharacteristic', invoke: () => BleManager.unsubscribeFromCharacteristic('device-offline', 'service', 'char') },
    ];

    it.each(guarded)('$label rejects with a DEVICE_NOT_CONNECTED BleNitroError', async ({ invoke }) => {
      mockNative.isConnected.mockReturnValue(false);

      const rejection = await invoke().catch(e => e);

      expect(rejection).toBeInstanceOf(BleNitroError);
      expect(rejection).toMatchObject({ domain: BLE_NITRO_LIBRARY_DOMAIN, code: BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, message: 'Device not connected' });
    });

    test('getCharacteristics throws a DEVICE_NOT_CONNECTED BleNitroError', () => {
      mockNative.isConnected.mockReturnValue(false);

      let thrown: unknown;
      try {
        BleManager.getCharacteristics('device-offline', 'service');
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeInstanceOf(BleNitroError);
      expect(thrown).toMatchObject({ code: BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED });
    });
  });

  test('a library error with libraryCode UNKNOWN (0) is still a BleNitroError', async () => {
    mockNative.requestBluetoothEnable.mockImplementation((callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(false, libraryError(BleNitroLibraryErrorCode.UNKNOWN, 'Connection failed'));
    });

    const rejection = await BleManager.requestBluetoothEnable().catch(e => e);

    expect(rejection).toBeInstanceOf(BleNitroError);
    expect(rejection).toMatchObject({ code: BleNitroLibraryErrorCode.UNKNOWN, message: 'Connection failed' });
  });

  test('getServices rejects with the discovery error instead of hanging', async () => {
    mockNative.isConnected.mockReturnValue(true);
    mockNative.discoverServices.mockImplementation((_deviceId: string, callback: (success: boolean, error?: BLENativeError) => void) => {
      callback(false, platformError('CBATTErrorDomain', 5, 'Authentication is insufficient.'));
    });

    const rejection = await BleManager.getServices('device-discovery-fail').catch(e => e);

    expect(rejection).toBeInstanceOf(BlePlatformError);
    expect(rejection).toMatchObject(platformError('CBATTErrorDomain', 5, 'Authentication is insufficient.'));
  });

  test('startScan can start again after native reports a start failure synchronously', () => {
    mockNative.stopScan.mockImplementation(() => true);
    BleManager.stopScan();

    mockNative.startScan.mockImplementationOnce((_filter, callback) => {
      callback(null, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, 'Bluetooth is not powered on'));
    });
    const onError = jest.fn();
    BleManager.startScan({}, jest.fn(), onError);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(BleNitroError);
    expect(onError.mock.calls[0][0]).toMatchObject({ code: BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE });

    mockNative.startScan.mockImplementationOnce(() => {});
    BleManager.startScan({}, jest.fn());

    // Not short-circuited by a stale "already scanning" flag
    expect(mockNative.startScan).toHaveBeenCalledTimes(2);
    BleManager.stopScan();
  });

  test('findAndConnect rejects with BleTimeoutError when the device is not found', async () => {
    jest.useFakeTimers();
    mockNative.isConnected.mockReturnValue(false);
    mockNative.stopScan.mockImplementation(() => true);
    mockNative.startScan.mockImplementation(() => {});

    const promise = BleManager.findAndConnect('device-missing', { scanTimeout: 1000 });
    jest.advanceTimersByTime(1000);
    const rejection = await promise.catch(e => e);

    expect(rejection).toBeInstanceOf(BleTimeoutError);
    expect(rejection).toMatchObject({ code: BleNitroLibraryErrorCode.TIMEOUT, message: 'Scan timed out after 1000ms' });

    jest.useRealTimers();
  });

  test('findAndConnect rejects with the scan error instead of waiting for the timeout', async () => {
    mockNative.isConnected.mockReturnValue(false);
    mockNative.stopScan.mockImplementation(() => true);
    mockNative.startScan.mockImplementation((_filter, callback) => {
      callback(null, platformError('android.bluetoothLe.scan', 6, 'Scanning too frequently'));
    });

    const rejection = await BleManager.findAndConnect('device-scan-fail', { scanTimeout: 60_000 }).catch(e => e);

    expect(rejection).toBeInstanceOf(BlePlatformError);
    expect(rejection).toMatchObject(platformError('android.bluetoothLe.scan', 6, 'Scanning too frequently'));
  });
});

describe('disconnect on a connect iOS restored still pending', () => {
  type ConnectCallback = (success: boolean, deviceId: string, error?: BLENativeError) => void;
  type DisconnectCallback = (success: boolean, error?: BLENativeError) => void;
  type RestoreCallback = (peripherals: NativeBLEDevice[]) => void;

  const createMock = BleNitroNativeFactory.create as jest.Mock;
  let saved: { isConnected?: (...args: never[]) => unknown, connect?: (...args: never[]) => unknown, disconnect?: (...args: never[]) => unknown } = {};

  const restoredPeripheral = (id: string, isConnected: boolean): NativeBLEDevice => ({
    id,
    name: 'Restored Device',
    rssi: 0,
    manufacturerData: { companyIdentifiers: [] },
    serviceData: { services: [] },
    serviceUUIDs: [],
    isConnectable: true,
    isConnected,
  });

  // A manager with state restoration, and the restore callback native would call on it.
  const restoringManager = (onRestoredState?: (peripherals: BLEDevice[]) => void, restoreIdentifier: string | null = 'restore-id') => {
    const manager = new BleNitroManager({ restoreIdentifier: restoreIdentifier ?? undefined, onRestoredState });
    const calls = createMock.mock.calls;
    const restore = calls[calls.length - 1]?.[1] as RestoreCallback;
    return { manager, restore };
  };

  beforeEach(() => {
    saved = {
      isConnected: mockNative.isConnected.getMockImplementation(),
      connect: mockNative.connect.getMockImplementation(),
      disconnect: mockNative.disconnect.getMockImplementation(),
    };
    createMock.mockImplementation(() => mockNativeInstance);
    mockNative.isConnected.mockImplementation(() => false);
    mockNative.disconnect.mockImplementation((_id: string, callback: DisconnectCallback) => {
      callback(true, undefined);
    });
  });

  afterEach(() => {
    mockNative.isConnected.mockReset().mockImplementation(saved.isConnected);
    mockNative.connect.mockReset().mockImplementation(saved.connect);
    mockNative.disconnect.mockReset().mockImplementation(saved.disconnect);
  });

  test('calls native for a device restored with a connect pending, once', async () => {
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-restored', false)]);

    await expect(manager.disconnect('device-restored')).resolves.toBe('device-restored');
    expect(mockNative.disconnect).toHaveBeenCalledWith('device-restored', expect.any(Function));

    // The cancelled request is gone: a second disconnect has nothing left to cancel.
    await manager.disconnect('device-restored');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(1);
  });

  test('resolves and forgets the device when native reports deviceNotConnected', async () => {
    mockNative.disconnect.mockImplementation((_id: string, callback: DisconnectCallback) => {
      callback(false, libraryError(BleNitroLibraryErrorCode.DEVICE_NOT_CONNECTED, 'Device not connected'));
    });
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-gone', false)]);

    await expect(manager.disconnect('device-gone')).resolves.toBe('device-gone');
    await manager.disconnect('device-gone');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(1);
  });

  test.each([
    // iOS before the central is powered on (a disconnect from onRestoredState can get there first).
    ['Bluetooth is not powered on yet', BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, 'Bluetooth is not powered on'],
    ['native disconnect fails otherwise', BleNitroLibraryErrorCode.NATIVE_EXCEPTION, 'Disconnect error: boom'],
  ])('keeps the device cancellable when %s', async (_label, code, message) => {
    mockNative.disconnect.mockImplementationOnce((_id: string, callback: DisconnectCallback) => {
      callback(false, libraryError(code, message));
    });
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-retry', false)]);

    await expect(manager.disconnect('device-retry')).rejects.toMatchObject({ code });
    await expect(manager.disconnect('device-retry')).resolves.toBe('device-retry');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(2);
  });

  test('does not track a device restored connected', async () => {
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-was-connected', true)]);

    // It has since dropped (isConnected false): nothing to cancel.
    await manager.disconnect('device-was-connected');
    expect(mockNative.disconnect).not.toHaveBeenCalled();
  });

  test('a disconnect from inside onRestoredState reaches native', async () => {
    let disconnecting: Promise<string> | undefined;
    const { manager, restore } = restoringManager((peripherals) => {
      disconnecting = manager.disconnect(peripherals[0]?.id ?? '');
    });
    restore([restoredPeripheral('device-in-callback', false)]);

    await expect(disconnecting).resolves.toBe('device-in-callback');
    expect(mockNative.disconnect).toHaveBeenCalledWith('device-in-callback', expect.any(Function));
  });

  test('tracks the device when restored state is buffered for the deprecated onRestoredState()', async () => {
    const { manager, restore } = restoringManager(undefined);
    restore([restoredPeripheral('device-buffered', false)]);

    await manager.disconnect('device-buffered');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['resolves', true],
    ['rejects', false],
  ])('a connect that %s settles the restored request', async (_label, success) => {
    mockNative.connect.mockImplementation((id: string, callback: ConnectCallback) => {
      if (success) {
        callback(true, id);
      } else {
        callback(false, '', libraryError(BleNitroLibraryErrorCode.UNKNOWN, 'Connection failed'));
      }
    });
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-taken-over', false)]);

    await manager.connect('device-taken-over').catch(() => undefined);
    // Connected or failed, the link has since dropped: nothing left to cancel.
    await manager.disconnect('device-taken-over');
    expect(mockNative.disconnect).not.toHaveBeenCalled();
  });

  test('a connect taking the request over stays cancellable while Bluetooth is not powered on yet', async () => {
    let pendingConnect: ConnectCallback | undefined;
    mockNative.connect.mockImplementation((_id: string, callback: ConnectCallback) => {
      pendingConnect = callback;
    });
    // iOS refuses the first cancel (central not powered on) and leaves the connect pending, then
    // cancels it on the retry.
    mockNative.disconnect
      .mockImplementationOnce((_id: string, callback: DisconnectCallback) => {
        callback(false, libraryError(BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE, 'Bluetooth is not powered on'));
      })
      .mockImplementationOnce((_id: string, callback: DisconnectCallback) => {
        pendingConnect?.(false, '', libraryError(BleNitroLibraryErrorCode.CONNECTION_CANCELLED, 'Connection cancelled'));
        callback(true, undefined);
      });
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-takeover-early', false)]);

    const connecting = manager.connect('device-takeover-early').catch(e => e);
    await expect(manager.disconnect('device-takeover-early')).rejects.toMatchObject({ code: BleNitroLibraryErrorCode.BLUETOOTH_UNAVAILABLE });

    await expect(manager.disconnect('device-takeover-early')).resolves.toBe('device-takeover-early');
    await expect(connecting).resolves.toMatchObject({ code: BleNitroLibraryErrorCode.CONNECTION_CANCELLED });

    // Both records are settled: nothing left to cancel.
    await manager.disconnect('device-takeover-early');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(2);
  });

  test('a connect that throws synchronously leaves the restored request cancellable', async () => {
    mockNative.connect.mockImplementation(() => {
      throw new Error('native threw');
    });
    const { manager, restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-connect-throws', false)]);

    await expect(manager.connect('device-connect-throws')).rejects.toThrow('native threw');
    await manager.disconnect('device-connect-throws');
    expect(mockNative.disconnect).toHaveBeenCalledTimes(1);
  });

  test('tracks nothing without a restore identifier', async () => {
    const { manager, restore } = restoringManager(() => {}, null);
    restore([restoredPeripheral('device-no-restore', false)]);

    await manager.disconnect('device-no-restore');
    expect(mockNative.disconnect).not.toHaveBeenCalled();
  });

  test('is tracked per manager', async () => {
    const { restore } = restoringManager(() => {});
    restore([restoredPeripheral('device-other-manager', false)]);

    await BleManager.disconnect('device-other-manager');
    expect(mockNative.disconnect).not.toHaveBeenCalled();
  });
});

describe('native failure without an error object', () => {
  type NativeCallback = (...args: unknown[]) => void;

  // Invokes the native method's completion callback (always its last function
  // argument) with a failure result and no error object.
  const failWithoutError = (...failureArgs: unknown[]) => (...args: unknown[]) => {
    const callbacks = args.filter((arg): arg is NativeCallback => typeof arg === 'function');
    const callback = callbacks[callbacks.length - 1];
    callback?.(...failureArgs);
  };

  const cases: { label: string, native: jest.Mock, failureArgs: unknown[], connected: boolean, invoke: () => Promise<unknown> }[] = [
    {
      label: 'connect',
      native: mockNative.connect,
      failureArgs: [false, '', undefined],
      connected: false,
      invoke: () => BleManager.connect('device-unknown'),
    },
    {
      label: 'disconnect',
      native: mockNative.disconnect,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.disconnect('device-unknown'),
    },
    {
      label: 'readRSSI',
      native: mockNative.readRSSI,
      failureArgs: [false, 0, undefined],
      connected: true,
      invoke: () => BleManager.readRSSI('device-unknown'),
    },
    {
      label: 'discoverServices',
      native: mockNative.discoverServices,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.discoverServices('device-unknown'),
    },
    {
      label: 'getServicesWithCharacteristics',
      native: mockNative.discoverServicesWithCharacteristics,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.getServicesWithCharacteristics('device-unknown'),
    },
    {
      label: 'readCharacteristic',
      native: mockNative.readCharacteristic,
      failureArgs: [false, new ArrayBuffer(0), undefined],
      connected: true,
      invoke: () => BleManager.readCharacteristic('device-unknown', 'service', 'char'),
    },
    {
      label: 'writeCharacteristic',
      native: mockNative.writeCharacteristic,
      failureArgs: [false, new ArrayBuffer(0), undefined],
      connected: true,
      invoke: () => BleManager.writeCharacteristic('device-unknown', 'service', 'char', [0x01]),
    },
    {
      label: 'subscribeToCharacteristic',
      native: mockNative.subscribeToCharacteristic,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.subscribeToCharacteristic('device-unknown', 'service', 'char', jest.fn()),
    },
    {
      label: 'unsubscribeFromCharacteristic',
      native: mockNative.unsubscribeFromCharacteristic,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.unsubscribeFromCharacteristic('device-unknown', 'service', 'char'),
    },
    {
      label: 'requestBluetoothEnable',
      native: mockNative.requestBluetoothEnable,
      failureArgs: [false, undefined],
      connected: true,
      invoke: () => BleManager.requestBluetoothEnable(),
    },
  ];

  afterEach(() => {
    jest.resetAllMocks();
  });

  it.each(cases)('$label rejects with an UNKNOWN BleNitroError', async ({ native, failureArgs, connected, invoke }) => {
    mockNative.isConnected.mockReturnValue(connected);
    native.mockImplementation(failWithoutError(...failureArgs));

    const rejection = await invoke().then(() => undefined, (error: unknown) => error);

    expect(rejection).toBeInstanceOf(BleNitroError);
    expect(rejection).toMatchObject({ domain: BLE_NITRO_LIBRARY_DOMAIN, code: BleNitroLibraryErrorCode.UNKNOWN });
    expect((rejection as Error).message).toMatch(/^Unknown error: /);
  });
});
