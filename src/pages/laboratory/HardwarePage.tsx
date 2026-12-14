import { useState } from 'react'
import { useBioScope } from '../../context/BioScopeContext'
import { SelectControl } from '../../components/controls/SelectControl'
import { HardwarePanel } from '../../components/hardware/HardwarePanel'
import { HardwareScope } from '../../components/hardware/HardwareScope'
import type { HardwareTrace } from '../../components/hardware/HardwareScope'
import { PageLink } from '../../navigation/router'
import { LabHeading, Scope } from './shared'

const analogVoltage: HardwareTrace[] = [{ label: 'AIN voltage estimate', accent: 'green', value: sample => 'voltage' in sample ? sample.voltage : null }]
const analogCodes: HardwareTrace[] = [{ label: 'Hardware ADC code', accent: 'amber', step: true, value: sample => 'raw' in sample ? sample.raw : null }]
const analogConversionCodes: HardwareTrace[] = [...analogCodes, { label: 'DAC command code', accent: 'purple', step: true, value: sample => sample.dac?.code ?? null }]
const redCounts: HardwareTrace[] = [{ label: 'Red counts', accent: 'amber', value: sample => 'red' in sample ? sample.red : null }]
const infraredCounts: HardwareTrace[] = [{ label: 'IR counts', accent: 'green', value: sample => 'infrared' in sample ? sample.infrared : null }]
const predictedAout: HardwareTrace[] = [{ label: 'Predicted AOUT', accent: 'purple', step: true, value: sample => sample.dac?.predictedVoltage ?? null }]
const loopbackAout: HardwareTrace[] = [...predictedAout, { label: 'Measured AOUT estimate', accent: 'cyan', value: sample => sample.dac?.loopbackVoltageEstimate ?? null }]
const verticalScaleOptions = [{ value: 'auto', label: 'Auto (visible samples)' }, { value: 'full', label: 'Full sensor range' }] as const

export function HardwarePage() {
  const s = useBioScope()
  const [verticalScale, setVerticalScale] = useState<'auto' | 'full'>('auto')
  const { client, snapshot, receiving } = s.bluetooth
  const latest = s.hardwareMode ? client.capture().at(-1) : undefined
  const hasCapture = latest !== undefined
  const metadata = snapshot.metadata?.version === 2 ? snapshot.metadata : null
  const inputChannel = snapshot.deviceState?.inputChannel ?? metadata?.pcf.inputChannel
  const ppg = latest?.kind === 'ppg' || latest?.kind === 'ppg-dac'
  const physicalDac = latest?.kind === 'ppg-dac' || (latest?.kind === 'analog' && inputChannel !== metadata?.pcf.loopbackChannel)
  const windowSeconds = s.zoomWindow ?? Math.max(ppg ? 6 : 0, s.config.scope.timePerDivision * 10)
  const traceProps = { capture: client.capture, live: snapshot.status === 'connected', sampleRate: snapshot.hardwareSampleRate, windowSeconds }
  const reference = metadata ? metadata.pcf.referenceMv / 1000 : 0

  return <div className="lab-page hardware-page page-enter">
    <LabHeading number="05" label="HARDWARE INTERFACE" title="From simulation to reality.">Connect an ESP32 over Bluetooth to view live optical PPG or follow an analog signal through the physical ADC and DAC.</LabHeading>
    <HardwarePanel bluetooth={s.bluetooth} latest={latest} renderFps={s.hardwareMode ? s.acquisition.renderFps : 0} onConnect={s.connect} />
    <section className="hardware-visualization" aria-labelledby="hardware-visual-title" data-source={hasCapture ? 'hardware' : 'none'}>
      <div className="hardware-visual-heading"><div><span className="section-index">03 / SIGNAL VISUALIZATION</span><h2 id="hardware-visual-title">A trace from the bench.</h2></div><span className="experiment-note">{hasCapture ? receiving ? 'RECEIVED HARDWARE DATA' : 'LAST RECEIVED CAPTURE · FROZEN' : 'NO HARDWARE SAMPLES'}</span></div>
      {metadata && hasCapture ? <>
        {ppg && <SelectControl label="PPG vertical scale" value={verticalScale} options={verticalScaleOptions} onChange={setVerticalScale} />}
        <div className="hardware-chain" key={snapshot.captureId}>
          {ppg ? <>
            <HardwareScope {...traceProps} channel="01" title="MAX30102 red PPG" subtitle="Raw red optical samples" unit="Optical counts" upperLimit={262143} autoScale={verticalScale === 'auto'} traces={redCounts} />
            <HardwareScope {...traceProps} channel="02" title="MAX30102 infrared PPG" subtitle="Raw infrared optical samples" unit="Optical counts" upperLimit={262143} autoScale={verticalScale === 'auto'} traces={infraredCounts} />
          </> : <>
            <HardwareScope {...traceProps} channel="01" title={`PCF8591 AIN${inputChannel}`} subtitle="Voltage estimated from actual ADC codes" unit="Voltage (V)" upperLimit={reference} traces={analogVoltage} />
            <HardwareScope {...traceProps} channel="02" title="PCF8591 conversion codes" subtitle="Original 8-bit samples and DAC commands when driving AOUT" unit="8-bit code" upperLimit={255} traces={physicalDac ? analogConversionCodes : analogCodes} />
          </>}
          {physicalDac && <HardwareScope {...traceProps} channel="03" title="PCF8591 physical DAC" subtitle={metadata.pcf.loopbackChannel === null ? 'Predicted AOUT from acknowledged DAC writes' : 'Predicted AOUT and sampled physical loopback'} unit="Voltage (V)" upperLimit={reference} traces={metadata.pcf.loopbackChannel === null ? predictedAout : loopbackAout} />}
        </div>
        <p className="comparison-scale-note">{ppg ? 'Red and infrared traces show optical intensity in counts. The DAC, when enabled, outputs a scaled reconstruction of changes in the infrared counts.' : 'ADC codes come directly from the PCF8591. The AIN trace estimates voltage using the configured reference. View the educational ADC/DAC model in its laboratory pages.'} Missing slots remain gaps.</p>
      </> : latest?.kind === 'classic' && s.acquisition.engine.active ? <>
        <div className="hardware-chain"><Scope stage="analog" /><Scope stage="adc" /><Scope stage="dac" /></div>
        <p className="comparison-scale-note">The classic ESP32 sends raw ADC counts. The first trace joins adjacent voltage estimates. The ADC and DAC plots use the educational software models.</p>
      </> : <div className="hardware-empty"><div className="waiting-graticule" aria-hidden="true"><span>y</span><i /><i /><i /><i /><b>INPUT / —</b><span>t</span></div><div><span className="section-index">INSTRUMENT STANDBY</span><h3>No signal received yet.</h3><p>Choose Connect ESP32 above, then select BioScope-ESP32-C3. Live samples appear here after the browser subscribes.</p></div></div>}
    </section>
    <section className="hardware-primer">
      <div><span className="section-index">PHYSICAL CONNECTION / ESP32-C3</span><h2>A safe signal.<br />A shared ground.</h2></div>
      <div>
        <p>Check the board labels before wiring. The C3 sketches default to SDA on GPIO5 and SCL on GPIO6. Connect both modules to those same lines at 100 kHz and join all grounds. Verify both breakout power requirements and 3.3 V I²C levels before connecting.</p>
        <p>Feed the PCF8591 input within its reference range. For physical DAC readback, wire AOUT to the dedicated AIN2 input and enable loopback in the C3 sketch. The MAX30102 supplies optical counts over I²C.</p>
        <p>Open BioScope in Chrome or Edge over HTTPS or localhost with Bluetooth enabled.</p>
        <PageLink className="text-link" href="/signal">Continue in Signal Studio ↗</PageLink>
      </div>
    </section>
  </div>
}
