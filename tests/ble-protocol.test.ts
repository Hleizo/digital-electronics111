import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BlePacketDecoder, parseCalibrationMetadata, parseFirmwareMetadata, parseC3DeviceState, rawToVoltage, BLE_UUIDS, BLE_CONTROL_UUID, BLE_STATUS_UUID } from '../src/services/bluetooth/protocol.ts'
import { readFileSync } from 'node:fs'

function packet(first: number, values: number[], flags = 0) {
  const view = new DataView(new ArrayBuffer(4 + values.length * 2))
  view.setUint16(0, first, true); view.setUint8(2, values.length); view.setUint8(3, flags)
  values.forEach((value, index) => view.setUint16(4 + index * 2, value, true))
  return view
}
function metadata(data: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
const calibration = { version: 1, sampleRateHz: 100, rawBits: 12, adcPin: 34, attenuationDb: 11, calibrated: true, source: 'eFuse Vref line fitting', points: [[0, 125], [2048, 1600], [4095, 3090]] }

test('BLE UUIDs are distinct and packets retain raw counts and exact sample timing', () => {
  assert.equal(new Set(Object.values(BLE_UUIDS)).size, 3)
  const decoder = new BlePacketDecoder()
  const result = decoder.decode(packet(4500, [0, 100, 2048, 4095]))
  assert.deepEqual(result.map(sample => sample.raw), [0, 100, 2048, 4095])
  assert.deepEqual(result.map(sample => sample.timeSeconds), [0, .01, .02, .03])
  assert.equal(result[0].voltage, 0)
  assert.equal(result[3].voltage, 3.1)
  assert.equal(decoder.receivedSamples, 4)
})

test('browser service/characteristic UUIDs and sample rate match the actual reference firmware', () => {
  const firmware = readFileSync(new URL('../firmware/BioScopeESP32/BioScopeESP32.ino', import.meta.url), 'utf8')
  for (const uuid of Object.values(BLE_UUIDS)) assert.ok(firmware.includes(`"${uuid}"`), `Missing matching firmware UUID ${uuid}`)
  assert.match(firmware, /SAMPLE_RATE_HZ\s*=\s*100\s*;/)
  assert.match(firmware, /BATCH_SIZE\s*=\s*4\s*;/)
  assert.match(firmware, /RAW_MAX\s*=\s*4095\s*;/)
})

test('sample sequence gaps are measured, not filled with artificial samples', () => {
  const decoder = new BlePacketDecoder()
  decoder.decode(packet(100, [1, 2, 3, 4]))
  const next = decoder.decode(packet(108, [5, 6]))
  assert.equal(decoder.lostSamples, 4)
  assert.equal(decoder.gapEvents, 1)
  assert.equal(decoder.receivedSamples, 6)
  assert.deepEqual(next.map(sample => sample.timeSeconds), [.08, .09])
})

test('duplicate, old and overlapping packets never move acquisition time backwards', () => {
  const decoder = new BlePacketDecoder()
  decoder.decode(packet(10, [1, 2, 3, 4]))
  assert.deepEqual(decoder.decode(packet(10, [1, 2, 3, 4])), [])
  assert.deepEqual(decoder.decode(packet(5, [8, 8])), [])
  const overlapped = decoder.decode(packet(12, [3, 4, 5, 6]))
  assert.deepEqual(overlapped.map(sample => sample.raw), [5, 6])
  assert.deepEqual(overlapped.map(sample => sample.timeSeconds), [.04, .05])
  assert.equal(decoder.receivedSamples, 6)
  assert.equal(decoder.lostSamples, 0)
  assert.equal(decoder.duplicatePackets, 3)
})

test('uint16 sequence rollover inside and between packets preserves continuous timestamps', () => {
  const decoder = new BlePacketDecoder()
  decoder.decode(packet(65534, [1, 2, 3, 4]))
  const after = decoder.decode(packet(2, [5, 6, 7, 8]))
  assert.deepEqual(after.map(sample => sample.timeSeconds), [.04, .05, .06, .07])
  assert.equal(decoder.lostSamples, 0)
  assert.equal(decoder.decode(packet(65534, [1, 2, 3, 4])).length, 0)
  const gap = decoder.decode(packet(8, [9]))
  assert.equal(decoder.lostSamples, 2)
  assert.equal(gap[0].timeSeconds, .1)
})

test('invalid lengths, counts, flags and 12-bit raw overflows are rejected atomically', () => {
  const decoder = new BlePacketDecoder()
  decoder.decode(packet(100, [1]))
  for (const bad of [new DataView(new ArrayBuffer(3)), packet(101, []), packet(101, [1,2,3,4,5]), packet(101, [4096]), packet(101, [1], 1), new DataView(new ArrayBuffer(7))]) assert.throws(() => decoder.decode(bad), RangeError)
  assert.equal(decoder.receivedSamples, 1)
  assert.equal(decoder.lostSamples, 0)
  assert.equal(decoder.decode(packet(101, [8]))[0].timeSeconds, .01)
})

test('DataView byte offsets are honored and notification buffers are not retained', () => {
  const original = packet(12, [1, 4095])
  const bytes = new Uint8Array(20)
  bytes.set(new Uint8Array(original.buffer), 5)
  const decoder = new BlePacketDecoder()
  const samples = decoder.decode(new DataView(bytes.buffer, 5, original.byteLength))
  bytes.fill(0)
  assert.deepEqual(samples.map(sample => sample.raw), [1,4095])
})

test('device calibration interpolates millivolts without forcing raw endpoints to 0 or 3.3 V', () => {
  const parsed = parseCalibrationMetadata(metadata(calibration))
  assert.equal(rawToVoltage(0, parsed), .125)
  assert.equal(rawToVoltage(2048, parsed), 1.6)
  assert.equal(rawToVoltage(4095, parsed), 3.09)
  assert.equal(rawToVoltage(1024, parsed), .8625)
  const decoder = new BlePacketDecoder()
  assert.equal(decoder.decode(packet(0, [2048]), parsed)[0].voltage, 1.6)
})

test('raw-only and uncalibrated metadata use an explicit approximate 3.1 V scaling', () => {
  const parsed = parseCalibrationMetadata(metadata({ ...calibration, calibrated: false, source: 'No eFuse', points: [] }))
  assert.equal(rawToVoltage(4095, parsed), 3.1)
  assert.equal(rawToVoltage(2048), 2048 / 4095 * 3.1)
  for (const raw of [-1, .5, 4096, NaN]) assert.throws(() => rawToVoltage(raw), RangeError)
})

test('metadata validation rejects wrong hardware configuration, unbounded payloads and invalid curves', () => {
  for (const data of [null, {}, { ...calibration, sampleRateHz: 200 }, { ...calibration, rawBits: 8 }, { ...calibration, adcPin: 35 }, { ...calibration, attenuationDb: 0 }, { ...calibration, points: [[0,0]] }, { ...calibration, points: [[0,0],[4095,4000]] }, { ...calibration, points: [[0,0],[2000,2000],[4095,1500]] }, { ...calibration, points: [[0,0],[0,1],[4095,3100]] }]) assert.throws(() => parseCalibrationMetadata(metadata(data)))
  assert.throws(() => parseCalibrationMetadata(new DataView(new ArrayBuffer(513))))
})

test('long streams keep decoder state bounded and timestamps correct across multiple sequence wraps', () => {
  const decoder = new BlePacketDecoder()
  for (let i = 0; i < 100000; i += 4) assert.equal(decoder.decode(packet(i % 65536, [1,2,3,4])).length, 4)
  assert.equal(decoder.receivedSamples, 100000)
  assert.equal(decoder.lostSamples, 0)
  const last = decoder.decode(packet(100000 % 65536, [4095]))
  assert.equal(last[0].timeSeconds, 1000)
  assert.equal(Object.values(decoder).some(value => Array.isArray(value)), false)
})

const c3Metadata = {
  version: 2, board: 'esp32-c3',
  pcf: { address: 0x48, bits: 8, inputChannel: 0, loopbackChannel: 2, referenceMv: 3300, sampleRateHz: 100 },
  ppg: { address: 0x57, bits: 18, sampleRateHz: 25, countsPerDacCode: 8, baselineSamples: 20 },
}

function bytes(...values: number[]) {
  return new DataView(Uint8Array.from(values).buffer)
}

test('C3 firmware advertises the agreed UUIDs, modes, sample timing and batch limits', () => {
  const firmware = readFileSync(new URL('../firmware/BioScopeESP32C3/BioScopeESP32C3.ino', import.meta.url), 'utf8')
  for (const uuid of [...Object.values(BLE_UUIDS), BLE_CONTROL_UUID, BLE_STATUS_UUID]) assert.ok(firmware.includes(`"${uuid}"`))
  assert.match(firmware, /enum Mode : uint8_t \{ Analog = 1, Ppg = 2, PpgDac = 3 \}/)
  assert.match(firmware, /ANALOG_SAMPLE_RATE_HZ = 100;/)
  assert.match(firmware, /PPG_SENSOR_RATE_HZ = 100;/)
  assert.match(firmware, /PPG_FIFO_AVERAGE = 4;/)
  assert.match(firmware, /PPG_SAMPLE_RATE_HZ = PPG_SENSOR_RATE_HZ \/ PPG_FIFO_AVERAGE;/)
  assert.match(firmware, /ANALOG_BATCH_SIZE = 4;/)
  assert.match(firmware, /PPG_BATCH_SIZE = 2;/)
})

test('C3 metadata validates references, channel conflicts, optical resolution, and mode status', () => {
  assert.deepEqual(parseFirmwareMetadata(metadata(c3Metadata)), c3Metadata)
  assert.throws(() => parseFirmwareMetadata(metadata({ ...c3Metadata, pcf: { ...c3Metadata.pcf, loopbackChannel: 0 } })), /ESP32-C3 metadata/)
  assert.throws(() => parseFirmwareMetadata(metadata({ ...c3Metadata, ppg: { ...c3Metadata.ppg, bits: 8 } })), /ESP32-C3 metadata/)
  assert.deepEqual(parseC3DeviceState(bytes(3, 63, 2, 0)), { mode: 'ppg-dac', epoch: 63, pcf: 'ready', ppg: 'missing' })
  for (const bad of [bytes(4, 0, 2, 2), bytes(1, 64, 2, 2), bytes(1, 0, 4, 2)]) assert.throws(() => parseC3DeviceState(bad), RangeError)
})

test('C3 analog preserves 8-bit codes and distinguishes nominal DAC output from ADC loopback', () => {
  const decoder = new BlePacketDecoder()
  const data = parseFirmwareMetadata(metadata(c3Metadata))
  const samples = decoder.decode(bytes(0xff, 0xff, 2, 5, 255, 255, 253, 3, 0, 0, 0, 1), data)
  assert.deepEqual(samples, [
    { kind: 'analog', timeSeconds: 0, raw: 255, voltage: 255 * 3.3 / 256, dac: { code: 255, predictedVoltage: 255 * 3.3 / 256, loopbackRaw: 253, loopbackVoltageEstimate: 253 * 3.3 / 256 } },
    { kind: 'analog', timeSeconds: .01, raw: 0, voltage: 0, dac: { code: 0, predictedVoltage: 0, loopbackRaw: null, loopbackVoltageEstimate: null } },
  ])
  assert.equal(decoder.decode(bytes(1, 0, 1, 5, 4, 0, 0, 0), data)[0].dac, null)
  assert.throws(() => decoder.decode(bytes(2, 0, 1, 5, 4, 0, 0, 2), data), /inconsistent/)
  const noLoop = parseFirmwareMetadata(metadata({ ...c3Metadata, pcf: { ...c3Metadata.pcf, loopbackChannel: null } }))
  assert.throws(() => decoder.decode(bytes(2, 0, 1, 5, 4, 4, 4, 3), noLoop), /inconsistent/)
  assert.equal(decoder.receivedSamples, 3)
})

test('C3 optical frames retain full optical counts and FIFO timing without exposing analog volts', () => {
  const data = parseFirmwareMetadata(metadata(c3Metadata))
  const decoder = new BlePacketDecoder()
  const frame = decoder.decode(bytes(8, 0, 2, 6, 0xff, 0xff, 3, 0x34, 0x12, 2, 0, 0, 0, 1, 0, 0), data)
  assert.deepEqual(frame, [
    { kind: 'ppg', timeSeconds: 0, red: 262143, infrared: 0x21234, dac: null },
    { kind: 'ppg', timeSeconds: .04, red: 0, infrared: 1, dac: null },
  ])
  assert.throws(() => decoder.decode(bytes(10, 0, 1, 6, 0, 0, 4, 0, 0, 0), data), /reserved bits/)
  assert.equal(decoder.decode(bytes(11, 0, 1, 6, 1, 0, 0, 0, 0, 0), data)[0].timeSeconds, .12)
  assert.equal(decoder.lostSamples, 1)
  const [reconstructed] = new BlePacketDecoder().decode(bytes(0, 0, 1, 11, 0x78, 0x56, 0x0e, 1, 0, 3, 128, 120), data)
  assert.equal('voltage' in reconstructed, false)
  assert.deepEqual(reconstructed, { kind: 'ppg-dac', timeSeconds: 0, red: 0x25678, infrared: 0x30001, dac: { code: 128, predictedVoltage: 1.65, loopbackRaw: 120, loopbackVoltageEstimate: 120 * 3.3 / 256 } })
})
