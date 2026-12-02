import { MAX_TIME_WINDOW_SECONDS } from '../../config/defaults.ts'
import type { BluetoothAdapter, BluetoothCharacteristic, BluetoothDeviceHandle, C3DeviceState, C3Mode, ConnectionStage, HardwareSample, HardwareStatus } from './types'
import { BLE_CONTROL_UUID, BLE_INPUT_STATUS_UUID, BLE_STATUS_UUID, BLE_UUIDS, BlePacketDecoder, C3_DISCONNECT_COMMAND, C3_INPUT_COMMAND_BASE, C3_MODE_IDS, HARDWARE_SAMPLE_RATE, parseC3DeviceState, parseFirmwareMetadata, sampleRateForMode, UnsupportedHardwareConfigurationError } from './protocol.ts'
export type { AnalogHardwareSample, BluetoothAdapter, BluetoothCharacteristic, BluetoothDeviceHandle, BluetoothGattServer, BluetoothService, BluetoothStatus, C3Mode, ConnectionStage, HardwareSample, HardwareStatus } from './types'
export { BLE_CONTROL_UUID, BLE_INPUT_STATUS_UUID, BLE_STATUS_UUID, BLE_UUIDS, HARDWARE_SAMPLE_RATE, HARDWARE_SAMPLE_INTERVAL_SECONDS, RAW_ADC_MAXIMUM, APPROXIMATE_INPUT_MAXIMUM_VOLTS, BlePacketDecoder, parseCalibrationMetadata, rawToVoltage } from './protocol.ts'
export type { C3Metadata, CalibrationMetadata } from './protocol'

export const CONNECTION_STAGES: Record<ConnectionStage, string> = {
  idle: 'Waiting for connection',
  discovery: 'Device discovery',
  connection: 'BLE connection',
  service: 'Service discovery',
  metadata: 'Firmware metadata',
  subscription: 'Notification subscription',
  sensor: 'Sensor initialization',
  samples: 'Sample reception',
}

function nativeAdapter(): BluetoothAdapter | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { bluetooth?: BluetoothAdapter }).bluetooth
}
export function getBluetoothSupport(): { supported: boolean; message: string } {
  if (typeof window !== 'undefined' && !window.isSecureContext) return { supported: false, message: 'Web Bluetooth requires a secure context. Open BioScope using HTTPS or localhost.' }
  if (!nativeAdapter()) return { supported: false, message: 'This browser does not support Web Bluetooth. Use a compatible Chrome or Edge browser with Bluetooth enabled.' }
  return { supported: true, message: 'Choose Connect ESP32 to select a nearby BioScope BLE device. Bluetooth access requires your action and permission.' }
}
export const BLUETOOTH_AVAILABLE = typeof navigator !== 'undefined' && !!nativeAdapter() && (typeof window === 'undefined' || window.isSecureContext)
const CLASSIC_VOLTAGE_SOURCE = 'Approximate raw / 4095 × 3.1 V, assuming 11 dB attenuation'
const DISCONNECT_TIMEOUT_MS = 800

function captureCounters() {
  return { lastPacketAt: null, lastSampleAt: null, receivedSamples: 0, lostSamples: 0, gapEvents: 0, duplicatePackets: 0, invalidPackets: 0, notificationCount: 0 }
}
function initialStatus(captureId = 0): HardwareStatus {
  return {
    ...captureCounters(), captureId, status: 'disconnected', stage: 'idle', deviceName: null,
    error: null, controlError: null, metadata: null, deviceState: null, pendingMode: null, pendingInput: null,
    hardwareSampleRate: HARDWARE_SAMPLE_RATE, approximateVoltage: true, voltageSource: CLASSIC_VOLTAGE_SOURCE, calibrationMessage: null,
  }
}
function bluetoothError(error: unknown, stage: ConnectionStage): string {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  const detail = error instanceof Error ? error.message : ''
  if (name === 'NotFoundError' && stage === 'discovery') return 'No ESP32 selected or device not found. Power the board and choose BioScope-ESP32-C3 or BioScope-ESP32 in the chooser.'
  if (name === 'NotAllowedError') return 'Bluetooth permission denied. Allow this site to access the selected ESP32 and retry using Connect ESP32.'
  if (name === 'SecurityError') return 'Bluetooth access was blocked. Use HTTPS or localhost, allow site permissions, and start connection from the Connect ESP32 button.'
  if (name === 'NotSupportedError') return 'Bluetooth is unavailable or unsupported on this browser/device. Enable the Bluetooth adapter and use a compatible browser.'
  if (stage === 'service') return `The BioScope GATT service or a required characteristic is unavailable. Check that the board runs the matching firmware. ${detail}`
  if (stage === 'metadata') return detail || 'Unable to read the firmware metadata.'
  if (stage === 'subscription') return `Notification subscription failed. Reconnect to the board and check that its sample characteristic supports notifications. ${detail}`
  if (stage === 'sensor') return `Unable to read sensor initialization status from the ESP32-C3. ${detail}`
  return `ESP32 connection failed or Bluetooth is disabled/unavailable. Enable Bluetooth, move the board nearby and reconnect. ${detail}`
}
interface TransportOptions { bluetooth?: BluetoothAdapter; secureContext?: boolean; now?: () => number }

/** connect() is called directly from a button: native requestDevice enforces
 * user activation. The recent hardware capture remains available across routes. */
export class Esp32Bluetooth {
  private state = initialStatus()
  private decoder = new BlePacketDecoder()
  private readonly samples: HardwareSample[] = []
  private device: BluetoothDeviceHandle | null = null
  private characteristic: BluetoothCharacteristic | null = null
  private control: BluetoothCharacteristic | null = null
  private deviceStatus: BluetoothCharacteristic | null = null
  private controlBusy = false
  private listeners = new Set<() => void>()
  private sampleListeners = new Set<(samples: HardwareSample[]) => void>()
  private attempt = 0
  private readonly options: TransportOptions
  private readonly now: () => number
  constructor(options: TransportOptions = {}) { this.options = options; this.now = options.now ?? (() => performance.now()) }
  snapshot = (): HardwareStatus => this.state
  capture = (): readonly HardwareSample[] => this.samples
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  onSamples = (listener: (samples: HardwareSample[]) => void) => { this.sampleListeners.add(listener); return () => { this.sampleListeners.delete(listener) } }
  private update(values: Partial<HardwareStatus>) { this.state = { ...this.state, ...values }; this.listeners.forEach(listener => listener()) }
  private get pendingControl() { return this.state.pendingMode !== null || this.state.pendingInput !== null }
  private get channelSelection() { return this.state.metadata?.version === 2 && this.state.metadata.pcf.channelSelection === true }
  private readonly received = (event: Event) => {
    if (event.currentTarget !== this.characteristic || this.state.status !== 'connected' || this.pendingControl) return
    const value = this.characteristic?.value, notificationCount = this.state.notificationCount + 1
    const { deviceState, metadata, hardwareSampleRate } = this.state
    let samples: HardwareSample[]
    try {
      if (!value) throw new RangeError('Invalid data packet: notification has no payload')
      if (deviceState && value.byteLength >= 4) {
        const format = value.getUint8(3)
        if ((format & 3) !== 0 && format !== (deviceState.epoch << 2 | C3_MODE_IDS[deviceState.mode])) {
          const epochAdvance = ((format >> 2) - deviceState.epoch + 64) % 64
          if (epochAdvance > 0 && epochAdvance < 32) void this.refreshDeviceStatus()
          return
        }
      }
      samples = this.decoder.decode(value, metadata)
    } catch (error) { this.update({ notificationCount, invalidPackets: this.state.invalidPackets + 1, error: error instanceof Error ? error.message : 'Invalid data packet received from ESP32.' }); return }
    const now = this.now()
    if (samples.length) {
      this.samples.push(...samples)
      const cutoff = samples.at(-1)!.timeSeconds - MAX_TIME_WINDOW_SECONDS
      const keep = Math.ceil(MAX_TIME_WINDOW_SECONDS * hardwareSampleRate) + 2
      let prune = Math.max(0, this.samples.length - keep)
      while (prune < this.samples.length && this.samples[prune].timeSeconds < cutoff) prune++
      if (prune) this.samples.splice(0, prune)
    }
    this.update({ notificationCount, receivedSamples: this.decoder.receivedSamples, lostSamples: this.decoder.lostSamples, gapEvents: this.decoder.gapEvents, duplicatePackets: this.decoder.duplicatePackets, lastPacketAt: now, lastSampleAt: samples.length ? now : this.state.lastSampleAt, error: null })
    if (samples.length) this.sampleListeners.forEach(listener => listener(samples))
  }
  private readonly disconnected = (event: Event) => {
    if (event.currentTarget !== this.device) return
    this.attempt++; this.cleanup()
    this.update({ status: 'disconnected', stage: this.state.status === 'connected' ? 'connection' : this.state.stage, pendingMode: null, pendingInput: null, error: 'ESP32 disconnected. Select Connect ESP32 to reconnect.' })
  }
  private cleanup() {
    this.characteristic?.removeEventListener('characteristicvaluechanged', this.received)
    this.device?.removeEventListener('gattserverdisconnected', this.disconnected)
    this.characteristic = null; this.device = null; this.control = null; this.deviceStatus = null; this.controlBusy = false
  }

  private applyDeviceState(deviceState: C3DeviceState) {
    const previous = this.state.deviceState
    const metadata = this.state.metadata
    if (metadata?.version !== 2) return
    if (previous && (previous.mode !== deviceState.mode || previous.epoch !== deviceState.epoch || previous.inputChannel !== deviceState.inputChannel)) {
      this.decoder = new BlePacketDecoder()
      this.samples.length = 0
      this.update({ ...captureCounters(), captureId: this.state.captureId + 1, error: null, deviceState, hardwareSampleRate: sampleRateForMode(metadata, deviceState.mode) })
    } else if (!previous || previous.pcf !== deviceState.pcf || previous.ppg !== deviceState.ppg) {
      this.update({ deviceState, hardwareSampleRate: sampleRateForMode(metadata, deviceState.mode) })
    }
  }

  async refreshDeviceStatus(): Promise<void> {
    const deviceStatus = this.deviceStatus
    if (!deviceStatus || this.state.status !== 'connected' || this.controlBusy || this.pendingControl) return
    const attempt = this.attempt
    this.controlBusy = true
    try {
      const deviceState = parseC3DeviceState(await deviceStatus.readValue(), this.channelSelection)
      if (attempt !== this.attempt) return
      this.applyDeviceState(deviceState)
      if (this.state.controlError?.startsWith('Sensor status')) this.update({ controlError: null })
    } catch {
      if (attempt === this.attempt) this.update({ controlError: 'Sensor status is unavailable. Check the BLE link or reconnect.' })
    } finally {
      if (attempt === this.attempt) this.controlBusy = false
    }
  }

  setAcquisitionMode(mode: C3Mode): Promise<void> {
    return this.changeAcquisition(mode, null)
  }

  setInputChannel(channel: number): Promise<void> {
    if (!this.channelSelection || !Number.isInteger(channel) || channel < 0 || channel > 3) return Promise.resolve()
    return this.changeAcquisition('analog', channel)
  }

  private async changeAcquisition(mode: C3Mode, channel: number | null): Promise<void> {
    const control = this.control, deviceStatus = this.deviceStatus, previous = this.state.deviceState
    if (!control?.writeValueWithResponse || !deviceStatus || !previous || this.state.status !== 'connected' || this.pendingControl) return
    if (previous.mode === mode && (channel === null || previous.inputChannel === channel)) return
    const attempt = this.attempt
    this.update({ pendingMode: channel === null ? mode : null, pendingInput: channel, controlError: null })
    // Let a status poll finish before writing. Web Bluetooth serializes GATT requests.
    while (this.controlBusy && attempt === this.attempt) await new Promise(resolve => setTimeout(resolve, 25))
    if (attempt !== this.attempt) return
    this.controlBusy = true
    try {
      await control.writeValueWithResponse(Uint8Array.of(channel === null ? C3_MODE_IDS[mode] : C3_INPUT_COMMAND_BASE + channel))
      for (let i = 0; i < 30 && attempt === this.attempt; i++) {
        const deviceState = parseC3DeviceState(await deviceStatus.readValue(), this.channelSelection)
        if (attempt !== this.attempt) return
        if (deviceState.mode === mode && deviceState.epoch !== previous.epoch &&
            (channel === null || deviceState.inputChannel === channel)) {
          this.applyDeviceState(deviceState)
          return
        }
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      throw new Error(channel === null ? 'The board did not confirm the requested acquisition mode.' : 'The board did not confirm the requested PCF8591 input.')
    } catch (error) {
      if (attempt === this.attempt) this.update({ controlError: error instanceof Error ? error.message : 'ESP32-C3 acquisition change failed.' })
    } finally {
      if (attempt === this.attempt) {
        this.controlBusy = false
        this.update({ pendingMode: null, pendingInput: null })
      }
    }
  }
  async connect(scanAll = false): Promise<void> {
    if (this.state.status !== 'disconnected') return
    const bluetooth = this.options.bluetooth ?? nativeAdapter(), secure = this.options.secureContext ?? (typeof window === 'undefined' || window.isSecureContext)
    if (!secure || !bluetooth) { this.update({ stage: 'discovery', error: !secure ? 'Web Bluetooth requires HTTPS or localhost.' : getBluetoothSupport().message }); return }
    const attempt = ++this.attempt
    this.decoder = new BlePacketDecoder()
    this.samples.length = 0
    this.update({ ...initialStatus(this.state.captureId + 1), status: 'connecting', stage: 'discovery' })
    let selected: BluetoothDeviceHandle | null = null
    try {
      // requestDevice is the first asynchronous operation, preserving user activation.
      const optionalServices = [BLE_UUIDS.service]
      selected = await bluetooth.requestDevice(scanAll
        ? { acceptAllDevices: true, optionalServices }
        : { filters: [{ services: [BLE_UUIDS.service] }, { namePrefix: 'BioScope-ESP32' }], optionalServices })
      if (attempt !== this.attempt) return
      this.update({ deviceName: selected.name || 'Unnamed ESP32', stage: 'connection' })
      if (!selected.gatt) throw new Error('The selected device has no BLE GATT server.')
      this.device = selected; selected.addEventListener('gattserverdisconnected', this.disconnected)
      const server = await selected.gatt.connect()
      if (attempt !== this.attempt) { if (this.device !== selected) selected.gatt.disconnect(); return }
      this.update({ stage: 'service' })
      const service = await server.getPrimaryService(BLE_UUIDS.service)
      if (attempt !== this.attempt) return
      const characteristic = await service.getCharacteristic(BLE_UUIDS.data)
      if (attempt !== this.attempt) return
      this.update({ stage: 'metadata' })
      try {
        const info = await service.getCharacteristic(BLE_UUIDS.metadata)
        if (attempt !== this.attempt) return
        const metadata = parseFirmwareMetadata(await info.readValue())
        if (attempt !== this.attempt) return
        if (metadata.version === 2) {
          this.update({ metadata, voltageSource: `PCF8591 configured reference ${(metadata.pcf.referenceMv / 1000).toFixed(3)} V` })
        } else {
          if (selected.name?.startsWith('BioScope-ESP32-C3')) throw new UnsupportedHardwareConfigurationError('The ESP32-C3 must report protocol version 2.')
          this.update({ metadata, approximateVoltage: !metadata.calibrated, voltageSource: metadata.calibrated ? `${metadata.source}, piecewise raw-to-mV calibration` : CLASSIC_VOLTAGE_SOURCE, calibrationMessage: metadata.calibrated ? 'Device supplied an eFuse calibration lookup.' : `Device reports ${metadata.source}. The voltage is approximate.` })
        }
      } catch (error) {
        if (attempt !== this.attempt) return
        if (error instanceof UnsupportedHardwareConfigurationError || !/^BioScope-ESP32(?:$|\s)/.test(selected.name ?? '')) throw error
        this.update({ calibrationMessage: 'Classic device calibration is unavailable. Raw 12-bit counts are preserved. Voltage uses approximate 3.1 V scaling.' })
      }
      if (this.state.metadata?.version === 2) {
        this.update({ stage: 'service' })
        const control = await service.getCharacteristic(BLE_CONTROL_UUID)
        if (attempt !== this.attempt) return
        if (!control.writeValueWithResponse) throw new Error('This browser does not support acknowledged writes for the ESP32-C3 mode control.')
        this.control = control
        const deviceStatus = await service.getCharacteristic(this.channelSelection ? BLE_INPUT_STATUS_UUID : BLE_STATUS_UUID)
        if (attempt !== this.attempt) return
        this.deviceStatus = deviceStatus
      }
      this.update({ stage: 'subscription' })
      this.characteristic = characteristic; characteristic.addEventListener('characteristicvaluechanged', this.received)
      await characteristic.startNotifications()
      if (attempt !== this.attempt) return
      if (this.deviceStatus) {
        this.update({ stage: 'sensor' })
        const deviceState = parseC3DeviceState(await this.deviceStatus.readValue(), this.channelSelection)
        if (attempt !== this.attempt) return
        this.applyDeviceState(deviceState)
      }
      this.update({ status: 'connected', stage: 'samples', error: null })
    } catch (error) {
      if (attempt !== this.attempt) return
      const stage = this.state.stage
      this.cleanup(); selected?.gatt?.disconnect()
      let message = bluetoothError(error, stage)
      if (stage === 'discovery' && bluetooth.getAvailability) { try { if (!(await bluetooth.getAvailability())) message = 'Bluetooth is disabled or no adapter is available. Enable Bluetooth and select Connect ESP32 again.' } catch { /* Keep the original error. */ } }
      if (attempt === this.attempt) this.update({ status: 'disconnected', error: message })
    }
  }
  async disconnect(): Promise<void> {
    if (this.state.status === 'disconnecting') return
    this.attempt++
    const gatt = this.device?.gatt
    const metadata = this.state.metadata
    const control = metadata?.version === 2 && metadata.disconnectCommand ? this.control : null
    const controlBusy = this.controlBusy
    this.cleanup()
    if (gatt?.connected && control?.writeValueWithResponse) {
      this.update({ status: 'disconnecting', stage: 'idle', pendingMode: null, pendingInput: null, error: null, controlError: null })
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        // Let an outstanding sensor status or mode request finish first.
        if (controlBusy) await new Promise(resolve => setTimeout(resolve, 100))
        await Promise.race([
          control.writeValueWithResponse(Uint8Array.of(C3_DISCONNECT_COMMAND)),
          new Promise<void>(resolve => { timeout = setTimeout(resolve, DISCONNECT_TIMEOUT_MS) }),
        ])
      } catch {
        // The ESP32 may already have closed the radio link during the write.
      } finally {
        clearTimeout(timeout)
      }
    }
    gatt?.disconnect()
    this.update({ status: 'disconnected', stage: 'idle', pendingMode: null, pendingInput: null, error: null, controlError: null })
  }
}
