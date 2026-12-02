import { MAX_SAMPLING_FREQUENCY } from '../../config/defaults.ts'
import type { C3DeviceState, C3Mode, HardwareSample, PhysicalDacSample } from './types'

export const BLE_UUIDS = {
  service: '9d2f0001-7d9a-4b6f-8c20-1a5d3e700001',
  data: '9d2f0002-7d9a-4b6f-8c20-1a5d3e700001',
  metadata: '9d2f0003-7d9a-4b6f-8c20-1a5d3e700001',
} as const
export const BLE_CONTROL_UUID = '9d2f0004-7d9a-4b6f-8c20-1a5d3e700001'
export const BLE_STATUS_UUID = '9d2f0005-7d9a-4b6f-8c20-1a5d3e700001'
export const BLE_INPUT_STATUS_UUID = '9d2f0006-7d9a-4b6f-8c20-1a5d3e700001'
export const C3_INPUT_COMMAND_BASE = 0x10
export const C3_DISCONNECT_COMMAND = 0x20
export const HARDWARE_SAMPLE_RATE = 100
export const HARDWARE_SAMPLE_INTERVAL_SECONDS = 1 / HARDWARE_SAMPLE_RATE
export const RAW_ADC_MAXIMUM = 4095
// Approximate board-input scaling, NOT the ESP32's internal ADC reference.
export const APPROXIMATE_INPUT_MAXIMUM_VOLTS = 3.1
export interface CalibrationMetadata {
  version: 1; sampleRateHz: 100; rawBits: 12; adcPin: 34; attenuationDb: 11
  calibrated: boolean
  source: string
  points: readonly (readonly [number, number])[]
}
export interface C3Metadata {
  version: 2
  board: 'esp32-c3'
  disconnectCommand?: true
  pcf: { address: number; bits: 8; inputChannel: number; loopbackChannel: number | null; referenceMv: number; sampleRateHz: number; channelSelection?: true }
  ppg: { address: 0x57; bits: 18; sampleRateHz: number; countsPerDacCode: number; baselineSamples: number }
}
export type FirmwareMetadata = CalibrationMetadata | C3Metadata

export const C3_MODE_IDS = { analog: 1, ppg: 2, 'ppg-dac': 3 } as const
const C3_MODES = [undefined, 'analog', 'ppg', 'ppg-dac'] as const
const SENSOR_HEALTH = ['missing', 'initialization failed', 'ready', 'I²C transfer failed'] as const
const OPTICAL_MAXIMUM = 0x3ffff

export function sampleRateForMode(metadata: C3Metadata, mode: C3Mode) {
  return mode === 'analog' ? metadata.pcf.sampleRateHz : metadata.ppg.sampleRateHz
}

export function parseC3DeviceState(value: DataView, channelSelection = false): C3DeviceState {
  if (value.byteLength !== (channelSelection ? 5 : 4)) throw new RangeError('Unexpected ESP32-C3 device status length')
  const mode = C3_MODES[value.getUint8(0)]
  const epoch = value.getUint8(1)
  const pcf = SENSOR_HEALTH[value.getUint8(2)], ppg = SENSOR_HEALTH[value.getUint8(3)]
  if (!mode || epoch > 63 || !pcf || !ppg) throw new RangeError('Invalid ESP32-C3 mode or sensor status')
  if (!channelSelection) return { mode, epoch, pcf, ppg }
  const inputChannel = value.getUint8(4)
  if (inputChannel > 3) throw new RangeError('Invalid PCF8591 input channel')
  return { mode, epoch, pcf, ppg, inputChannel }
}

/** A device explicitly contradicting the reference protocol cannot safely use
 * our nominal sample clock or attenuation-dependent voltage fallback. */
export class UnsupportedHardwareConfigurationError extends TypeError {
  constructor(detail = 'Flash the matching BioScope ESP32-C3 or classic ESP32 firmware.') {
    super(`Unsupported ESP32 hardware configuration. ${detail}`)
    this.name = 'UnsupportedHardwareConfigurationError'
  }
}

function readMetadata(value: DataView): Record<string, unknown> {
  if (value.byteLength === 0 || value.byteLength > 512) throw new RangeError('Calibration metadata must contain 1–512 bytes')
  const metadata: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value))
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new TypeError('Firmware metadata must be an object')
  return metadata as Record<string, unknown>
}

export function parseCalibrationMetadata(value: DataView): CalibrationMetadata {
  return parseClassicMetadata(readMetadata(value))
}

function parseClassicMetadata(data: Record<string, unknown>): CalibrationMetadata {
  for (const [key, expected] of Object.entries({ version: 1, sampleRateHz: 100, rawBits: 12, adcPin: 34, attenuationDb: 11 })) {
    if (key in data && data[key] !== expected) throw new UnsupportedHardwareConfigurationError('Classic firmware uses protocol 1 with 100 Sa/s and 12-bit, 11 dB GPIO34 input.')
  }
  if (data.version !== 1 || data.sampleRateHz !== 100 || data.rawBits !== 12 || data.adcPin !== 34 || data.attenuationDb !== 11 || typeof data.calibrated !== 'boolean' || typeof data.source !== 'string' || data.source.length < 1 || data.source.length > 100 || !Array.isArray(data.points) || data.points.length > 17) throw new TypeError('Unsupported calibration metadata or hardware sampling configuration')
  const points: [number, number][] = []
  for (const point of data.points) {
    if (!Array.isArray(point) || point.length !== 2 || !Number.isInteger(point[0]) || point[0] < 0 || point[0] > RAW_ADC_MAXIMUM || typeof point[1] !== 'number' || !Number.isFinite(point[1]) || point[1] < 0 || point[1] > 3600) throw new RangeError('Invalid calibration point')
    if (points.length && (point[0] <= points.at(-1)![0] || point[1] < points.at(-1)![1])) throw new RangeError('Calibration points must be monotonic')
    points.push([point[0], point[1]])
  }
  if (data.calibrated && (points.length < 2 || points[0][0] !== 0 || points.at(-1)![0] !== RAW_ADC_MAXIMUM)) throw new RangeError('Calibrated metadata must cover raw readings 0–4095')
  return { version: 1, sampleRateHz: 100, rawBits: 12, adcPin: 34, attenuationDb: 11, calibrated: data.calibrated, source: data.source, points }
}

function integerIn(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum
}

export function parseFirmwareMetadata(value: DataView): FirmwareMetadata {
  const data = readMetadata(value)
  if (data.version !== 2) return parseClassicMetadata(data)
  const pcf = data.pcf as Record<string, unknown> | null | undefined
  const ppg = data.ppg as Record<string, unknown> | null | undefined
  if (data.board !== 'esp32-c3' || !pcf || !ppg ||
      pcf.bits !== 8 || !integerIn(pcf.address, 0x48, 0x4f) || !integerIn(pcf.inputChannel, 0, 3) ||
      (pcf.loopbackChannel !== null && (!integerIn(pcf.loopbackChannel, 0, 3) || pcf.loopbackChannel === pcf.inputChannel)) ||
      !integerIn(pcf.referenceMv, 1, 6000) || !integerIn(pcf.sampleRateHz, 1, MAX_SAMPLING_FREQUENCY) ||
      (pcf.channelSelection !== undefined && pcf.channelSelection !== true) ||
      ppg.address !== 0x57 || ppg.bits !== 18 || !integerIn(ppg.sampleRateHz, 1, MAX_SAMPLING_FREQUENCY) ||
      !integerIn(ppg.countsPerDacCode, 1, OPTICAL_MAXIMUM) || !integerIn(ppg.baselineSamples, 1, 65535)) {
    throw new UnsupportedHardwareConfigurationError('ESP32-C3 metadata is invalid. Flash the matching firmware.')
  }
  return {
    version: 2,
    board: data.board,
    ...(data.disconnectCommand === true && { disconnectCommand: true }),
    pcf: { address: pcf.address, bits: pcf.bits, inputChannel: pcf.inputChannel, loopbackChannel: pcf.loopbackChannel, referenceMv: pcf.referenceMv, sampleRateHz: pcf.sampleRateHz, ...(pcf.channelSelection === true && { channelSelection: true }) },
    ppg: { address: ppg.address, bits: ppg.bits, sampleRateHz: ppg.sampleRateHz, countsPerDacCode: ppg.countsPerDacCode, baselineSamples: ppg.baselineSamples },
  }
}

export function rawToVoltage(raw: number, metadata: CalibrationMetadata | null = null): number {
  if (!Number.isInteger(raw) || raw < 0 || raw > RAW_ADC_MAXIMUM) throw new RangeError('Raw ADC sample must be an integer from 0 to 4095')
  if (!metadata?.calibrated) return raw / RAW_ADC_MAXIMUM * APPROXIMATE_INPUT_MAXIMUM_VOLTS
  const points = metadata.points
  for (let i = 1; i < points.length; i++) {
    const [rightRaw, rightMv] = points[i]
    if (raw <= rightRaw) {
      const [leftRaw, leftMv] = points[i - 1]
      return (leftMv + (raw - leftRaw) / (rightRaw - leftRaw) * (rightMv - leftMv)) / 1000
    }
  }
  throw new RangeError('Calibrated raw input is not covered by metadata')
}

function pcfCodeToVoltage(code: number, metadata: C3Metadata) {
  return code * metadata.pcf.referenceMv / (256 * 1000)
}

function physicalDac(flags: number, code: number, loopback: number, metadata: C3Metadata): PhysicalDacSample | null {
  if (flags > 3 || (flags & 2) && (!(flags & 1) || metadata.pcf.loopbackChannel === null)) {
    throw new RangeError('Invalid data packet: inconsistent PCF8591 DAC/readback flags')
  }
  if (!(flags & 1)) return null
  return {
    code,
    predictedVoltage: pcfCodeToVoltage(code, metadata),
    loopbackRaw: flags & 2 ? loopback : null,
    loopbackVoltageEstimate: flags & 2 ? pcfCodeToVoltage(loopback, metadata) : null,
  }
}

function readC3Samples(value: DataView, count: number, mode: C3Mode, metadata: C3Metadata): HardwareSample[] {
  const bytesPerSample = mode === 'analog' ? 4 : mode === 'ppg' ? 6 : 8
  if (count < 1 || count > (mode === 'analog' ? 4 : 2) || value.byteLength !== 4 + count * bytesPerSample) {
    throw new RangeError('Invalid data packet: ESP32-C3 sample count or byte length')
  }
  const samples: HardwareSample[] = []
  for (let index = 0; index < count; index++) {
    const offset = 4 + index * bytesPerSample
    if (mode === 'analog') {
      const raw = value.getUint8(offset)
      const dac = physicalDac(value.getUint8(offset + 3), value.getUint8(offset + 1), value.getUint8(offset + 2), metadata)
      samples.push({ kind: mode, timeSeconds: 0, raw, voltage: pcfCodeToVoltage(raw, metadata), dac })
      continue
    }
    const redWord = value.getUint16(offset, true) + value.getUint8(offset + 2) * 65536
    const infrared = value.getUint16(offset + 3, true) + value.getUint8(offset + 5) * 65536
    if (infrared > OPTICAL_MAXIMUM || redWord > (mode === 'ppg' ? OPTICAL_MAXIMUM : 0xfffff)) {
      throw new RangeError('Invalid data packet: optical sample contains reserved bits')
    }
    const dac = mode === 'ppg-dac' ? physicalDac(redWord >>> 18, value.getUint8(offset + 6), value.getUint8(offset + 7), metadata) : null
    samples.push({ kind: mode, timeSeconds: 0, red: redWord & OPTICAL_MAXIMUM, infrared, dac })
  }
  return samples
}

function readClassicSamples(value: DataView, count: number, flags: number, metadata: CalibrationMetadata | null): HardwareSample[] {
  if (count < 1 || count > 4 || value.byteLength !== 4 + count * 2 || flags !== 0) {
    throw new RangeError('Invalid data packet: expected 1–4 uint16 raw readings, exact length, and reserved flags=0')
  }
  const samples: HardwareSample[] = []
  for (let index = 0; index < count; index++) {
    const raw = value.getUint16(4 + index * 2, true)
    if (raw > RAW_ADC_MAXIMUM) throw new RangeError('Invalid data packet: raw reading exceeds the classic 12-bit ADC range')
    samples.push({ kind: 'classic', timeSeconds: 0, raw, voltage: rawToVoltage(raw, metadata), dac: null })
  }
  return samples
}

/** No values are synthesized for packet gaps. uint16 ordering assumes fewer
 * than 32768 samples between accepted packets; reconnect resets longer outages. */
export class BlePacketDecoder {
  private expectedSequence: number | null = null
  private nextTimeIndex = 0
  receivedSamples = 0
  lostSamples = 0
  gapEvents = 0
  duplicatePackets = 0
  decode(value: DataView, metadata: FirmwareMetadata | null = null): HardwareSample[] {
    if (value.byteLength < 4) throw new RangeError('Invalid data packet: header is shorter than four bytes')
    const firstSequence = value.getUint16(0, true), count = value.getUint8(2), flags = value.getUint8(3)
    let interval = HARDWARE_SAMPLE_INTERVAL_SECONDS
    let readings: HardwareSample[]
    if (metadata?.version === 2) {
      const mode = C3_MODES[flags & 3]
      if (!mode) throw new RangeError('Invalid data packet: missing ESP32-C3 acquisition mode')
      interval = 1 / sampleRateForMode(metadata, mode)
      readings = readC3Samples(value, count, mode, metadata)
    } else {
      readings = readClassicSamples(value, count, flags, metadata)
    }
    if (this.expectedSequence === null) this.expectedSequence = firstSequence
    const forward = (firstSequence - this.expectedSequence + 65536) % 65536
    let skip = 0
    if (forward >= 32768) { skip = 65536 - forward; this.duplicatePackets++; if (skip >= count) return [] }
    else if (forward > 0) { this.lostSamples += forward; this.gapEvents++; this.nextTimeIndex += forward }
    const samples = readings.slice(skip)
    for (const sample of samples) sample.timeSeconds = this.nextTimeIndex++ * interval
    this.receivedSamples += samples.length
    this.expectedSequence = (firstSequence + count) % 65536
    return samples
  }
}
