import { useEffect, useRef, useState } from 'react'
import type { useBluetooth } from '../../hooks/useBluetooth'
import { CONNECTION_STAGES } from '../../services/bluetooth'
import type { C3Mode, HardwareSample } from '../../services/bluetooth'
import { MeasurementCard } from '../MeasurementCard'
import { StatusIndicator } from '../StatusIndicator'
import { SelectControl } from '../controls/SelectControl'
import './hardware.css'

interface Props {
  bluetooth: ReturnType<typeof useBluetooth>
  latest: HardwareSample | undefined
  renderFps: number
  onConnect: (scanAll?: boolean) => void
}

const modeOptions: { value: C3Mode; label: string }[] = [
  { value: 'analog', label: 'PCF8591 ADC/DAC' },
  { value: 'ppg', label: 'MAX30102 live PPG' },
  { value: 'ppg-dac', label: 'PPG to PCF8591 DAC' },
]
const inputOptions = ['0', '1', '2', '3'].map(value => ({ value, label: `AIN${value}` }))

export function HardwarePanel({ bluetooth, latest, renderFps, onConnect }: Props) {
  const { snapshot: data, support, ageSeconds, receiving, client } = bluetooth
  const [notificationHz, setNotificationHz] = useState(0)
  const previous = useRef({ captureId: data.captureId, count: data.notificationCount, time: performance.now() })
  useEffect(() => {
    const now = performance.now()
    const elapsed = (now - previous.current.time) / 1000
    if (data.captureId !== previous.current.captureId || elapsed >= 1) {
      setNotificationHz(data.captureId === previous.current.captureId ? Math.max(0, (data.notificationCount - previous.current.count) / elapsed) : 0)
      previous.current = { captureId: data.captureId, count: data.notificationCount, time: now }
    }
  }, [data.captureId, data.notificationCount, ageSeconds])

  const c3 = data.metadata?.version === 2 ? data.metadata : null
  const sensors = data.deviceState
  const mode = sensors?.mode
  const inputChannel = sensors?.inputChannel ?? c3?.pcf.inputChannel
  const controlPending = data.pendingMode !== null || data.pendingInput !== null
  const optical = latest && 'red' in latest ? latest : null
  const analog = latest && 'raw' in latest ? latest : null
  const dac = latest?.dac
  const pcfNeeded = mode === 'analog' || mode === 'ppg-dac'
  const inputIsLoopback = mode === 'analog' && c3?.pcf.loopbackChannel != null && inputChannel === c3.pcf.loopbackChannel
  const maxNeeded = mode === 'ppg' || mode === 'ppg-dac'
  const sensorFault = (pcfNeeded && sensors?.pcf !== 'ready') || (maxNeeded && sensors?.ppg !== 'ready')
  const transferFault = (pcfNeeded && sensors?.pcf === 'I²C transfer failed') || (maxNeeded && sensors?.ppg === 'I²C transfer failed')
  return <div className="hardware-panel">
    <section className="hardware-connection" aria-labelledby="hardware-title">
      <span className="section-index">01 / DEVICE CONNECTION</span>
      <div className="hardware-heading"><h3 id="hardware-title">Establish the link.</h3><StatusIndicator label={data.status} tone={data.status === 'connected' ? 'cyan' : 'neutral'} /></div>
      <p className="hardware-introduction">ESP32-C3 with PCF8591 and MAX30102, or a classic BioScope ESP32.</p>
      <div className="hardware-actions">
        <button className="primary-button" type="button" disabled={!support.supported || data.status !== 'disconnected'} onClick={() => onConnect()}>{data.status === 'connecting' ? 'Connecting…' : 'Connect ESP32'}</button>
        <button className="secondary-button" type="button" disabled={!support.supported || data.status !== 'disconnected'} onClick={() => onConnect(true)} title="Diagnostic chooser. Select your BioScope ESP32 among nearby Bluetooth LE devices.">Scan all BLE devices</button>
        <button className="secondary-button" type="button" disabled={data.status === 'disconnected' || data.status === 'disconnecting'} onClick={() => void client.disconnect()}>{data.status === 'disconnecting' ? 'Disconnecting…' : 'Disconnect ESP32'}</button>
      </div>
      <p className="hardware-device">Device <strong>{data.deviceName ?? 'None selected'}</strong> · <StatusIndicator label={receiving ? 'Receiving' : 'Not receiving'} tone={receiving ? 'green' : 'amber'} /></p>
      {!support.supported && <p className="hardware-message" role="status">{support.message}</p>}
      {data.error ? <p className="hardware-message" role="status"><strong>{CONNECTION_STAGES[data.stage]}.</strong> {data.error}</p>
        : data.status === 'connecting' ? <p className="hardware-footnote" role="status">{CONNECTION_STAGES[data.stage]}…</p>
        : data.status === 'connected' && <p className="hardware-footnote">BLE connected. Service discovered. Notifications subscribed.</p>}
      {c3 && sensors && <div className="hardware-sensors">
        <SelectControl label="Acquisition mode" value={data.pendingMode ?? sensors.mode} options={modeOptions}
          disabled={data.status !== 'connected' || controlPending} onChange={value => void client.setAcquisitionMode(value)} />
        {mode === 'analog' && (c3.pcf.channelSelection
          ? <SelectControl label="PCF8591 input channel" value={String(data.pendingInput ?? inputChannel)} options={inputOptions}
              disabled={data.status !== 'connected' || controlPending} onChange={value => void client.setInputChannel(Number(value))} />
          : <p className="hardware-footnote">This firmware uses fixed input AIN{inputChannel}. Update the ESP32-C3 firmware for channel selection.</p>)}
        <p className="hardware-footnote">Active source · <strong>{mode === 'analog' ? `PCF8591 AIN${inputChannel}` : 'MAX30102 red and IR'}</strong></p>
        <p className="hardware-footnote">Sensor status · PCF8591 (0x{c3.pcf.address.toString(16)}) <strong>{sensors.pcf}</strong> · MAX30102 (0x57) <strong>{sensors.ppg}</strong></p>
      </div>}
      {data.pendingMode && <p className="hardware-footnote" role="status">Waiting for the ESP32-C3 to confirm the mode change…</p>}
      {data.pendingInput !== null && <p className="hardware-footnote" role="status">Waiting for the ESP32-C3 to confirm AIN{data.pendingInput}…</p>}
      {data.controlError && <p className="hardware-message" role="status">{data.controlError}</p>}
      {data.status === 'connected' && sensorFault && <p className="hardware-message" role="status">
        <strong>{transferFault ? 'Sensor transfer.' : 'Sensor initialization.'}</strong> Check the status above for the selected mode. Verify I²C power, wiring, address, and the boot log in Serial Monitor.
      </p>}
      {data.status === 'connected' && !receiving && !controlPending && <p className="hardware-footnote" role="status">
        <strong>Sample reception.</strong> {data.lastSampleAt === null ? 'Waiting for the first valid sample. If this persists, check the sensor status and Serial Monitor.' : 'The stream is stale. The last capture is frozen.'}
      </p>}
    </section>
    <section className="hardware-acquisition" aria-labelledby="hardware-acquisition-title">
      <span className="section-index">02 / LIVE ACQUISITION</span>
      <div className="hardware-heading"><h3 id="hardware-acquisition-title">Read what arrives.</h3><span className="acquisition-provenance">{data.receivedSamples > 0 ? 'RECEIVED DATA / CURRENT OR LAST CAPTURE' : 'AWAITING FIRST SAMPLE'}</span></div>
      {mode === 'ppg' || mode === 'ppg-dac' ? <p className="hardware-calibration">MAX30102 red and infrared PPG · 18-bit digital optical counts.</p>
        : c3 ? <p className="hardware-calibration">PCF8591 AIN{inputChannel} · 8-bit hardware codes, 0–255 · {data.voltageSource}. AIN voltage is a code-derived estimate.</p>
        : data.status === 'connected' || analog ? <p className="hardware-calibration">{data.approximateVoltage ? 'APPROXIMATE VOLTAGE' : 'DEVICE CALIBRATION'} · {data.voltageSource}. Classic ESP32 ADC codes, 0–4095.</p> : null}
      {data.calibrationMessage && <p className="hardware-footnote">{data.calibrationMessage}</p>}
      {inputIsLoopback && <p className="hardware-footnote">AIN{inputChannel} is wired for AOUT loopback. Selecting it as the input turns DAC drive off to prevent feedback.</p>}
      {c3 && pcfNeeded && !inputIsLoopback && <p className="hardware-footnote">Physical AOUT conversion · reference {(c3.pcf.referenceMv / 1000).toFixed(3)} V · {c3.pcf.loopbackChannel === null ? 'loopback disabled' : `AOUT readback on AIN${c3.pcf.loopbackChannel}`}.
        {mode === 'ppg-dac' && ` IR scaled around code 128 · ${c3.ppg.countsPerDacCode} counts/code · baseline averaging factor ${c3.ppg.baselineSamples}.`}</p>}
      {mode === 'analog' && analog && dac && analog.raw === dac.code && <p className="hardware-footnote">The ADC and DAC code traces overlap when the DAC receives the same code that the ADC measured.</p>}
      <div className="hardware-values">
        {maxNeeded ? <>
          <MeasurementCard label="Red PPG" value={optical?.red ?? null} unit="counts" detail="Original MAX30102 FIFO reading" accent="amber" />
          <MeasurementCard label="Infrared PPG" value={optical?.infrared ?? null} unit="counts" detail="Original MAX30102 FIFO reading" accent="green" />
        </> : <>
          <MeasurementCard label="Raw hardware ADC" value={analog?.raw ?? null} detail={c3 ? 'PCF8591 · original 8-bit code' : 'Original ADC code'} accent="green" />
          <MeasurementCard label="Hardware voltage estimate" value={analog?.voltage.toFixed(4) ?? null} unit="V" detail={c3 ? 'Input estimate from the configured reference' : data.approximateVoltage ? 'Approximate · attenuation-dependent' : 'Device-provided calibration lookup'} accent="green" />
        </>}
        {c3 && pcfNeeded && !inputIsLoopback && <>
          <MeasurementCard label="DAC code written" value={dac?.code ?? null} detail="Acknowledged by the PCF8591 over I²C" accent="purple" />
          <MeasurementCard label="Predicted AOUT" value={dac?.predictedVoltage.toFixed(4) ?? null} unit="V" detail="Nominal PCF8591 transfer · code × Vref / 256" accent="purple" />
          {c3.pcf.loopbackChannel !== null && <>
            <MeasurementCard label="AOUT loopback ADC" value={dac?.loopbackRaw ?? null} detail={`Physical AOUT re-sampled on AIN${c3.pcf.loopbackChannel}`} accent="cyan" />
            <MeasurementCard label="Measured AOUT estimate" value={dac?.loopbackVoltageEstimate?.toFixed(4) ?? null} unit="V" detail="Voltage estimated from the actual loopback code" accent="cyan" />
          </>}
        </>}
        <MeasurementCard label="Hardware sample rate" value={data.deviceName ? data.hardwareSampleRate : null} unit="Sa/s" detail="Nominal device acquisition rate" />
        <MeasurementCard label="BLE notification rate" value={notificationHz.toFixed(1)} unit="Hz" detail="Measured arrivals" />
        {!maxNeeded && <MeasurementCard label="Browser rendering rate" value={renderFps.toFixed(0)} unit="FPS" detail="Separate from device sampling" />}
        <MeasurementCard label="Received samples" value={data.receivedSamples.toLocaleString()} detail="Accepted samples for this capture" />
        <MeasurementCard label="Packet loss events" value={data.gapEvents.toLocaleString()} detail="Detected sequence discontinuities" warning={data.lostSamples > 0} accent="amber" />
        <MeasurementCard label="Missing samples" value={data.lostSamples.toLocaleString()} detail="Slots missing from the received sequence" warning={data.lostSamples > 0} accent="amber" />
        <MeasurementCard label="Last packet age" value={ageSeconds?.toFixed(2) ?? null} unit="s" detail="Time since the browser received a packet" />
      </div>
      <p className="hardware-footnote">Invalid packets {data.invalidPackets} · Duplicate / old packets {data.duplicatePackets}.</p>
    </section>
  </div>
}
