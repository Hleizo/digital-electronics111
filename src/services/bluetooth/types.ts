import type { FirmwareMetadata } from './protocol'

export type C3Mode = 'analog' | 'ppg' | 'ppg-dac'
export type ConnectionStage = 'idle' | 'discovery' | 'connection' | 'service' | 'metadata' | 'subscription' | 'sensor' | 'samples'
export type SensorHealth = 'missing' | 'initialization failed' | 'ready' | 'I²C transfer failed'

export interface C3DeviceState { mode: C3Mode; epoch: number; pcf: SensorHealth; ppg: SensorHealth; inputChannel?: number }
export interface PhysicalDacSample {
  code: number
  predictedVoltage: number
  loopbackRaw: number | null
  loopbackVoltageEstimate: number | null
}
export interface AnalogHardwareSample {
  kind: 'classic' | 'analog'
  timeSeconds: number
  raw: number
  voltage: number
  dac: PhysicalDacSample | null
}
export interface OpticalHardwareSample {
  kind: 'ppg' | 'ppg-dac'
  timeSeconds: number
  red: number
  infrared: number
  dac: PhysicalDacSample | null
}
export type HardwareSample = AnalogHardwareSample | OpticalHardwareSample
export type BluetoothStatus = 'disconnected' | 'connecting' | 'connected' | 'disconnecting'
export interface HardwareStatus {
  status: BluetoothStatus
  stage: ConnectionStage
  deviceName: string | null
  error: string | null
  controlError: string | null
  metadata: FirmwareMetadata | null
  deviceState: C3DeviceState | null
  pendingMode: C3Mode | null
  pendingInput: number | null
  captureId: number
  lastPacketAt: number | null
  lastSampleAt: number | null
  receivedSamples: number
  lostSamples: number
  gapEvents: number
  duplicatePackets: number
  invalidPackets: number
  notificationCount: number
  hardwareSampleRate: number
  approximateVoltage: boolean
  voltageSource: string
  calibrationMessage: string | null
}
/** Structural declarations keep Web Bluetooth independent of type packages. */
export interface BluetoothCharacteristic extends EventTarget {
  value?: DataView
  startNotifications(): Promise<unknown>
  stopNotifications?(): Promise<unknown>
  readValue(): Promise<DataView>
  writeValueWithResponse?(value: BufferSource): Promise<void>
}
export interface BluetoothService { getCharacteristic(uuid: string): Promise<BluetoothCharacteristic> }
export interface BluetoothGattServer {
  connected: boolean
  connect(): Promise<BluetoothGattServer>
  disconnect(): void
  getPrimaryService(uuid: string): Promise<BluetoothService>
}
export interface BluetoothDeviceHandle extends EventTarget { name?: string; gatt?: BluetoothGattServer }
type BluetoothRequestOptions = { optionalServices: string[] } & (
  | { filters: ({ services: string[] } | { namePrefix: string })[]; acceptAllDevices?: never }
  | { acceptAllDevices: true; filters?: never }
)
export interface BluetoothAdapter {
  requestDevice(options: BluetoothRequestOptions): Promise<BluetoothDeviceHandle>
  getAvailability?(): Promise<boolean>
}
