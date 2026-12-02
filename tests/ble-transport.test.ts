import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Esp32Bluetooth, BLE_UUIDS, BLE_CONTROL_UUID, BLE_INPUT_STATUS_UUID, BLE_STATUS_UUID } from '../src/services/bluetooth/index.ts'
import type { BluetoothAdapter, BluetoothCharacteristic, BluetoothDeviceHandle, BluetoothGattServer, BluetoothService, HardwareSample } from '../src/services/bluetooth/types.ts'

function packet(first: number, readings: number[]) {
  const view = new DataView(new ArrayBuffer(4 + readings.length * 2))
  view.setUint16(0, first, true); view.setUint8(2, readings.length)
  readings.forEach((raw,index) => view.setUint16(4+index*2,raw,true))
  return view
}
function json(value: unknown) { const bytes = new TextEncoder().encode(JSON.stringify(value)); return new DataView(bytes.buffer) }
const calibration = { version:1,sampleRateHz:100,rawBits:12,adcPin:34,attenuationDb:11,calibrated:true,source:'Mock eFuse calibration',points:[[0,100],[4095,3100]] }

class Characteristic extends EventTarget implements BluetoothCharacteristic {
  value?: DataView
  started = 0
  private readonly payload?: DataView
  constructor(payload?: DataView) { super(); this.payload = payload }
  async startNotifications() { this.started++; return this }
  async readValue() { if (!this.payload) throw Error('No metadata'); return this.payload }
  notify(value: DataView) { this.value = value; this.dispatchEvent(new Event('characteristicvaluechanged')) }
}
function fixture(metadata: DataView | null = json(calibration), c3 = false, selectable = false) {
  const characteristic = new Characteristic()
  const metadataCharacteristic = new Characteristic(metadata ?? undefined)
  const settings = Uint8Array.of(1, 1, 2, 2, 0)
  const commands: number[] = []
  const control = new Characteristic()
  const status = new Characteristic()
  status.readValue = async () => new DataView(settings.slice(0, selectable ? 5 : 4).buffer)
  Object.assign(control, { async writeValueWithResponse(value: Uint8Array) {
    const command = value[0]
    commands.push(command)
    settings[0] = command >= 0x10 ? 1 : command
    settings[1] = (settings[1] + 1) & 63
    if (command >= 0x10) settings[4] = command - 0x10
  } })
  const requested: unknown[] = []
  const device = new EventTarget() as BluetoothDeviceHandle
  device.name = c3 ? 'BioScope-ESP32-C3' : 'BioScope-ESP32'
  const service: BluetoothService = { async getCharacteristic(uuid) { if (uuid===BLE_UUIDS.data) return characteristic; if(uuid===BLE_UUIDS.metadata && metadata) return metadataCharacteristic; if (c3 && uuid === BLE_CONTROL_UUID) return control; if (c3 && uuid === (selectable ? BLE_INPUT_STATUS_UUID : BLE_STATUS_UUID)) return status; throw Object.assign(Error('missing characteristic'),{name:'NotFoundError'}) } }
  const server: BluetoothGattServer = { connected:false,async connect(){this.connected=true;return this},disconnect(){this.connected=false;device.dispatchEvent(new Event('gattserverdisconnected'))},async getPrimaryService(uuid){assert.equal(uuid,BLE_UUIDS.service);return service} }
  device.gatt=server
  const bluetooth: BluetoothAdapter = { async requestDevice(options){requested.push(options);return device} }
  let now=0
  const transport=new Esp32Bluetooth({bluetooth,secureContext:true,now:()=>now})
  return { transport,characteristic,device,server,requested,control,commands,setSensorHealth(pcf: number, ppg: number){settings[2]=pcf;settings[3]=ppg},setNow(value:number){now=value} }
}

test('transport never opens a chooser without connect and subscribes to matching GATT notifications', async () => {
  const f=fixture()
  assert.equal(f.requested.length,0)
  assert.equal(f.transport.snapshot().status,'disconnected')
  await f.transport.connect()
  assert.deepEqual(f.requested,[{filters:[{services:[BLE_UUIDS.service]},{namePrefix:'BioScope-ESP32'}],optionalServices:[BLE_UUIDS.service]}])
  assert.equal(f.characteristic.started,1)
  assert.equal(f.transport.snapshot().deviceName,'BioScope-ESP32')
  assert.equal(f.transport.snapshot().status,'connected')
  assert.equal(f.transport.snapshot().approximateVoltage,false)
  assert.match(f.transport.snapshot().voltageSource,/eFuse/)
  await f.transport.connect()
  assert.equal(f.requested.length,1)
})

test('valid, duplicate, missing and invalid packets update diagnostics without fabricating samples', async () => {
  const f=fixture(), samples:HardwareSample[]=[]
  const unsubscribe=f.transport.onSamples(batch=>samples.push(...batch))
  await f.transport.connect()
  f.setNow(50);f.characteristic.notify(packet(100,[0,4095]))
  assert.equal(samples.length,2)
  assert.equal(samples[0].voltage,.1)
  assert.equal(samples[1].voltage,3.1)
  f.setNow(60);f.characteristic.notify(packet(100,[0,4095]))
  assert.equal(samples.length,2)
  assert.equal(f.transport.snapshot().lastPacketAt,60)
  assert.equal(f.transport.snapshot().lastSampleAt,50)
  f.setNow(70);f.characteristic.notify(packet(104,[100]))
  assert.equal(samples.length,3)
  assert.equal(f.transport.snapshot().lostSamples,2)
  assert.equal(f.transport.snapshot().gapEvents,1)
  assert.equal(f.transport.snapshot().duplicatePackets,1)
  f.characteristic.notify(new DataView(new ArrayBuffer(3)))
  assert.equal(f.transport.snapshot().invalidPackets,1)
  assert.match(f.transport.snapshot().error!,/Invalid data packet/)
  assert.equal(f.transport.snapshot().notificationCount,4)
  assert.equal(f.transport.snapshot().lastPacketAt,70)
  f.characteristic.notify(packet(105,[100]))
  assert.equal(f.transport.snapshot().error,null)
  unsubscribe();f.characteristic.notify(packet(106,[100]))
  assert.equal(samples.length,4)
})

test('missing or invalid calibration metadata remains explicit and preserves raw diagnostics', async () => {
  for (const metadata of [null,json({calibrated:true})]) {
    const f=fixture(metadata)
    await f.transport.connect()
    assert.equal(f.transport.snapshot().status,'connected')
    assert.equal(f.transport.snapshot().approximateVoltage,true)
    assert.match(f.transport.snapshot().calibrationMessage!,/approximate/)
    let batch:HardwareSample[]=[]
    f.transport.onSamples(samples=>{batch=samples})
    f.characteristic.notify(packet(0,[4095]))
    assert.equal(batch[0].raw,4095)
    assert.equal(batch[0].voltage,3.1)
  }
})

test('explicitly incompatible hardware metadata cannot silently use an incorrect sample clock or voltage scaling', async () => {
  for (const incompatible of [
    { ...calibration, sampleRateHz: 200 },
    { ...calibration, rawBits: 10 },
    { ...calibration, attenuationDb: 0 },
    { ...calibration, adcPin: 35 },
    { ...calibration, version: 2 },
  ]) {
    const f = fixture(json(incompatible))
    await f.transport.connect()
    assert.equal(f.transport.snapshot().status, 'disconnected')
    assert.equal(f.server.connected, false)
    assert.equal(f.characteristic.started, 0)
    assert.match(f.transport.snapshot().error!, /Unsupported ESP32 hardware configuration/)
    f.characteristic.notify(packet(0, [4095]))
    assert.equal(f.transport.snapshot().receivedSamples, 0)
  }
})

test('disconnect removes listeners, reports unexpected loss, and reconnect resets time and counters', async () => {
  const f=fixture()
  await f.transport.connect();f.characteristic.notify(packet(20,[0,100]))
  f.server.disconnect()
  assert.equal(f.transport.snapshot().status,'disconnected')
  assert.match(f.transport.snapshot().error!,/ESP32 disconnected/)
  f.characteristic.notify(packet(22,[100]))
  assert.equal(f.transport.snapshot().receivedSamples,2)
  await f.transport.connect()
  let received:HardwareSample[]=[]
  f.transport.onSamples(batch=>{received=batch})
  f.characteristic.notify(packet(300,[2048]))
  assert.equal(received[0].timeSeconds,0)
  assert.equal(f.transport.snapshot().receivedSamples,1)
  f.transport.disconnect();f.characteristic.notify(packet(301,[100]))
  assert.equal(f.transport.snapshot().receivedSamples,1)
  assert.equal(f.transport.snapshot().status,'disconnected')
  assert.equal(f.transport.snapshot().error,null)
})

test('snapshot is stable between updates and status subscribers can unsubscribe', async () => {
  const f=fixture()
  assert.equal(f.transport.snapshot(),f.transport.snapshot())
  let count=0
  const stop=f.transport.subscribe(()=>count++)
  await f.transport.connect()
  assert.ok(count>0)
  const original=count;stop();f.transport.disconnect()
  assert.equal(count,original)
})

test('insecure context, unavailable adapter, permission denial, selection cancellation and disabled Bluetooth report helpful messages', async () => {
  const insecure = new Esp32Bluetooth({secureContext:false,bluetooth:fixture().device as unknown as BluetoothAdapter})
  await insecure.connect();assert.match(insecure.snapshot().error!,/HTTPS or localhost/)
  const unavailable=new Esp32Bluetooth({secureContext:true})
  await unavailable.connect();assert.match(unavailable.snapshot().error!,/support Web Bluetooth/)
  for(const [name,expected] of [['NotAllowedError',/permission denied/],['NotFoundError',/device not found/],['SecurityError',/blocked/],['NetworkError',/Bluetooth is disabled/]] as const){
    const transport=new Esp32Bluetooth({secureContext:true,bluetooth:{async requestDevice(){throw Object.assign(Error('test'),{name})}}})
    await transport.connect();assert.match(transport.snapshot().error!,expected);assert.equal(transport.snapshot().status,'disconnected')
  }
  const disabled=new Esp32Bluetooth({secureContext:true,bluetooth:{async requestDevice(){throw Error('adapter off')},async getAvailability(){return false}}})
  await disabled.connect();assert.match(disabled.snapshot().error!,/Bluetooth is disabled/)
})

test('cancelling an in-flight chooser never starts a background GATT connection', async () => {
  const f=fixture();let finish:(device:BluetoothDeviceHandle)=>void=()=>{}
  const transport=new Esp32Bluetooth({secureContext:true,bluetooth:{requestDevice(){return new Promise(resolve=>{finish=resolve})}}})
  const pending=transport.connect();transport.disconnect();finish(f.device);await pending
  assert.equal(f.server.connected,false)
  assert.equal(transport.snapshot().status,'disconnected')
})

test('notification subscription failure disconnects and removes data listeners', async () => {
  const f=fixture()
  f.characteristic.startNotifications=async()=>{throw Object.assign(Error('notifications failed'),{name:'NetworkError'})}
  await f.transport.connect()
  assert.equal(f.transport.snapshot().status,'disconnected')
  assert.equal(f.server.connected,false)
  assert.match(f.transport.snapshot().error!,/Notification subscription failed/)
  assert.equal(f.transport.snapshot().stage, 'subscription')
  f.characteristic.notify(packet(0,[4095]))
  assert.equal(f.transport.snapshot().receivedSamples,0)
})

test('disconnect during pending GATT connection cannot later reactivate receiving', async () => {
  const f=fixture();let finish:()=>void=()=>{}
  f.server.connect=()=>new Promise(resolve=>{finish=()=>{f.server.connected=true;resolve(f.server)}})
  const connection=f.transport.connect()
  await Promise.resolve()
  f.transport.disconnect();finish();await connection
  assert.equal(f.server.connected,false)
  assert.equal(f.transport.snapshot().status,'disconnected')
  f.characteristic.notify(packet(0,[2048]))
  assert.equal(f.transport.snapshot().receivedSamples,0)
})

const c3Metadata = {
  version: 2, board: 'esp32-c3',
  pcf: { address: 72, bits: 8, inputChannel: 0, loopbackChannel: null, referenceMv: 3300, sampleRateHz: 100 },
  ppg: { address: 87, bits: 18, sampleRateHz: 50, countsPerDacCode: 16, baselineSamples: 64 },
}
function frame(...bytes: number[]) { return new DataView(Uint8Array.from(bytes).buffer) }

test('diagnostic scan requests all BLE devices and retains BioScope GATT access', async () => {
  const f = fixture(json(c3Metadata), true)
  await f.transport.connect(true)
  assert.deepEqual(f.requested, [{ acceptAllDevices: true, optionalServices: [BLE_UUIDS.service] }])
  assert.equal(f.transport.snapshot().deviceName, 'BioScope-ESP32-C3')
  assert.equal(f.transport.snapshot().stage, 'samples')
  assert.equal(f.characteristic.started, 1)
  await f.transport.disconnect()
  assert.deepEqual(f.commands, [])
})

test('a C3 that advertises link release receives the disconnect command before local GATT closes', async () => {
  const f = fixture(json({ ...c3Metadata, disconnectCommand: true }), true)
  let acknowledge!: () => void
  Object.assign(f.control, { writeValueWithResponse(value: Uint8Array) {
    f.commands.push(value[0])
    return new Promise<void>(resolve => { acknowledge = resolve })
  } })
  await f.transport.connect()
  const closing = f.transport.disconnect()
  assert.deepEqual(f.commands, [0x20])
  assert.equal(f.transport.snapshot().status, 'disconnecting')
  assert.equal(f.server.connected, true)
  f.server.disconnect()
  acknowledge()
  await closing
  assert.equal(f.transport.snapshot().status, 'disconnected')
  assert.equal(f.transport.snapshot().error, null)
})

test('C3 uses status to switch modes, suppresses old epochs, and updates sensor health independently', async () => {
  const f = fixture(json(c3Metadata), true)
  await f.transport.connect()
  assert.equal(f.transport.snapshot().stage, 'samples')
  assert.equal(f.transport.snapshot().deviceState?.mode, 'analog')
  f.characteristic.notify(frame(20, 0, 1, 5, 250, 250, 0, 1))
  assert.equal(f.transport.capture()[0].kind, 'analog')
  const analogCapture = f.transport.snapshot().captureId
  await f.transport.setAcquisitionMode('ppg')
  assert.equal(f.transport.snapshot().deviceState?.mode, 'ppg')
  assert.equal(f.transport.snapshot().hardwareSampleRate, 50)
  assert.equal(f.transport.snapshot().captureId, analogCapture + 1)
  f.characteristic.notify(frame(21, 0, 1, 5, 250, 250, 0, 1))
  assert.equal(f.transport.capture().length, 0)
  f.characteristic.notify(frame(90, 0, 1, 10, 1, 2, 3, 4, 5, 1))
  assert.equal(f.transport.capture()[0].timeSeconds, 0)
  assert.equal(f.transport.capture()[0].kind, 'ppg')
  f.setSensorHealth(0, 2)
  await f.transport.refreshDeviceStatus()
  assert.equal(f.transport.snapshot().deviceState?.pcf, 'missing')
  assert.equal(f.transport.snapshot().receivedSamples, 1)
})

test('C3 missing metadata fails safely and GATT discovery is diagnosed separately', async () => {
  const noMetadata = fixture(null, true)
  await noMetadata.transport.connect()
  assert.equal(noMetadata.transport.snapshot().stage, 'metadata')
  assert.equal(noMetadata.characteristic.started, 0)
  const noService = fixture()
  noService.server.getPrimaryService = async () => { throw new Error('missing service') }
  await noService.transport.connect()
  assert.equal(noService.transport.snapshot().stage, 'service')
})

test('C3 reads and acknowledges the selected input with the epoch and discards packets from the prior input', async () => {
  const metadata = json({ ...c3Metadata, pcf: { ...c3Metadata.pcf, channelSelection: true, loopbackChannel: 2 } })
  const f = fixture(metadata, true, true)
  await f.transport.connect()
  assert.equal(f.transport.snapshot().deviceState?.inputChannel, 0)
  f.characteristic.notify(frame(0, 0, 1, 5, 239, 239, 237, 3))
  const capture = f.transport.snapshot().captureId

  await f.transport.setInputChannel(2)
  assert.deepEqual(f.commands, [0x12])
  assert.equal(f.transport.snapshot().deviceState?.inputChannel, 2)
  assert.equal(f.transport.snapshot().captureId, capture + 1)
  f.characteristic.notify(frame(1, 0, 1, 5, 239, 239, 237, 3))
  assert.deepEqual(f.transport.capture(), [])
  f.characteristic.notify(frame(0, 0, 1, 9, 116, 0, 0, 0))
  assert.deepEqual(f.transport.capture(), [{ kind: 'analog', timeSeconds: 0, raw: 116, voltage: 116 * 3300 / 256000, dac: null }])

  await f.transport.setAcquisitionMode('ppg')
  await f.transport.setAcquisitionMode('analog')
  assert.equal(f.transport.snapshot().deviceState?.inputChannel, 2)
  await f.transport.setInputChannel(4)
  assert.deepEqual(f.commands, [0x12, 2, 1])
})
