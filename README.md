# BioScope

Biomedical ADC/DAC Oscilloscope for Approach 11 (sensor ADC) and Approach 12 (DAC reconstruction). React, TypeScript, Vite and Canvas; no backend. All displayed conversions use actual computed samples. ECG/PPG models are educational synthetic signals, not patient measurements.

## Install and start

Use Node.js 22.18+ or 24+ (Node 24 was used for validation).

```sh
npm install
npm run dev
```

Open the address printed by Vite. If PowerShell blocks `npm.ps1`, use `npm.cmd` instead of `npm`; no execution-policy change is needed. `npm run build` creates `dist/`, and `npm run preview` serves it locally.

## Pages and navigation

| Route | Workspace |
| --- | --- |
| `/` | Animated scientific journal and four-stage introduction |
| `/signal` | Signal Studio: source, timing, scales and acquisition |
| `/adc` | ADC Laboratory: codes, binary register, errors and transfer theory |
| `/dac` | DAC Laboratory: held/filtered reconstruction and R-2R explanation |
| `/comparison` | Synchronized chain and the existing 4-bit/8-bit comparisons |
| `/hardware` | ESP32-C3 and classic BLE, live PPG, PCF8591 conversion and diagnostics |

The shared session preserves settings, running acquisition, buffers and BLE connection across page navigation. Refreshing the browser starts a new session. Navigation uses browser History APIs without an added routing dependency. Production static hosting must serve `index.html` for these page paths while serving `/assets/` as real files; Vite development and preview servers handle this automatically. Deploy the complete `dist/` directory together so its HTML and hashed assets match.

Each laboratory has its own instrument layout: a dominant analog scope and side controls in Signal Studio; a linked analog/transfer-characteristic/digital view with a binary register and measurement table in ADC; a wide held/filtered output bench and labeled static R-2R/RC schematic in DAC; aligned paired ADC/DAC traces and a numerical 4/8-bit comparison table; and separate device, acquisition, and source-gated received-signal areas in Hardware. Hardware plots appear only after real received samples enter the hardware source. Compact method disclosures retain transfer equations, representative conversions and signed-error traces without crowding the main experiment.

The homepage is an independent, clearly labeled synthetic ECG illustration using the same pure models. It never starts laboratory acquisition or supplies hardware readings. Its hero supports pointer/keyboard inspection; scrolling reveals sampling, four-bit codes and RC reconstruction. Reduced-motion preferences stop automatic illustration and entry animations. The header hides downward and returns upward; mobile navigation supports Escape and keyboard focus.

## Simulation Mode

1. Open **Signal**, choose **Simulation**, select sine, triangle, square, ramp, DC, ECG-like or PPG-like, then **Start**.
2. Adjust amplitude, frequency, offset, phase and optional reproducible noise. DC uses the virtual potentiometer/voltage slider; amplitude, phase and frequency do not affect pure DC.
3. Change sampling frequency independently of display refresh and ADC resolution. Green is the continuous model, teal marks captured samples, rust shows ADC codes, and blue shows DAC zero-order hold. The optional filtered reconstruction is rust in the DAC panel.
4. Set time/voltage scales, ADC resolution/reference and filter cutoff. DAC settings follow ADC by default; independent settings show mismatch/overflow warnings. The comparisons use the same raw samples at 4 and 8 bits.
5. **Pause/Resume** freezes/continues all stages together. Acquisition **Reset** clears history; **Reset configuration** also restores settings. Settings reset on reload.

The default educational range is 0–3.3 V; 0–5 V is simulation only. Signals are never clamped before ADC conversion. Range/clipping and viewport overflow have separate warnings. Nyquist warnings include ECG's 32 harmonics, PPG's 16 harmonics and noise at 37/61/89 Hz. Ideal square, triangle and ramp have infinite harmonic tails and are never labeled perfectly band-limited. Equality with Nyquist also warns.

## ADC and DAC conventions

The ideal **ADC uses uniform bins with saturation**:

```text
Levels = 2^N
Delta = Vref / Levels
Code = clamp(floor(Vin / Delta), 0, Levels - 1)
Vquantized = (Code + 0.5) * Delta
ADC quantization error = sampled Vin - Vquantized
```

At 3.3 V, 8 bits gives 256 levels/codes 0–255 and Delta = **0.012890625 V = 12.890625 mV**. Four bits gives 16 levels/codes 0–15 and Delta = **0.20625 V**. For `0 <= Vin < Vref`, error lies approximately within ±Delta/2. Inputs below 0 or at/above Vref saturate and are flagged as clipped; their total conversion error is reported separately from normal quantization error. Utilization is unclamped `100 * Vin / Vref`.

The ideal **DAC uses endpoint mapping**, a different convention:

```text
MaximumCode = 2^N - 1
Vout = Code * Vref / MaximumCode
DAC increment = Vref / MaximumCode
```

Code 0 produces 0 V; maximum code produces Vref. A word too wide for a separately configured DAC saturates, with a warning. At the same reference, the ADC step ratio (4/8-bit) is 16; the DAC increment ratio is 17. An individual input can coincide with a 4-bit midpoint, so 8-bit absolute error need not improve at every single voltage.

The optional RC filter follows `yEnd = alpha*yStart + (1-alpha)*x`, with `alpha = exp(-2*pi*fc*dt)`. For uniform updates `dt = 1/fs`. Each captured code is held over its actual interval; the response inside that interval is evaluated continuously as `x + (yStart-x)*exp(-2*pi*fc*t)`. Initial state equals the first available output. Filter/settings edits recompute retained history; bypass does not restart acquisition.

**DAC reconstruction error** is `original(t) - reconstructed(t)` at the same acquisition time, including hold/filter lag. It differs from ADC midpoint error at a captured sample. RMS uses 2,048 uniform time-midpoint evaluations over the trailing **1 second**, shortened to available history; the actual window is shown. Filtering smooths transitions but cannot restore quantization/aliasing/clipping losses or increase resolution.

The R-2R schematic is educational. A conventional unloaded ladder gives `Vref * Code / 2^N`; endpoint mapping additionally normalizes gain by `2^N/(2^N-1)`. No physical ladder runs in the browser. Ideal models do not reproduce every hardware imperfection.

## ESP32 Live Mode

Use supported desktop Chrome or Edge, enable Bluetooth, and open BioScope over **HTTPS or localhost**. Open **ESP32** in the navigation and click **Connect ESP32**. The browser asks you to select the nearby board. The public demonstration is available at [BioScope Hardware](https://hleizo.github.io/digital-electronics111/hardware/).

- For the **ESP32-C3**, follow the [wiring, Arduino IDE, and demonstration guide](firmware/README.md), then choose **BioScope-ESP32-C3**. The Hardware page offers PCF8591 analog input and physical DAC at 100 samples/s, MAX30102 red/infrared optical PPG at 50 records/s, and optional PPG-to-DAC reconstruction.
- For the **classic ESP32**, follow the [original reference guide](firmware/BioScopeESP32/README.md) and choose **BioScope-ESP32**. It uses the original GPIO34 ADC and eFuse calibration path.

The PCF8591's 8-bit ADC codes and the MAX30102's 18-bit optical counts remain available in their original units. The browser labels the PCF8591 DAC prediction and the physical AOUT loopback estimate separately, when the loopback is wired and enabled. Analog voltage estimates can feed the educational ADC/DAC instruments. Optical counts stay on the Hardware page. The hardware guide describes BLE framing, timing, and sensor status. Disconnect or select **Simulation** to release the board. Stale samples leave a frozen trace.

## Validation and limits

```sh
npm test
npm run typecheck
npm run build
```

The dependency-free Node suite covers signal generation, sampling/buffering, ADC/binary/clipping, DAC/filter/errors, shared frame ordering, BLE parsing/GATT lifecycle and hardware-source isolation. No lint tool/script is configured; whitespace can be checked with `git diff --check`.

With the dev server running, `npm run test:browser` runs headless Chrome/Edge checks for all six routes, header/menu behavior, homepage motion, reduced motion, preserved sessions, controls, plots, math, responsiveness, bounded memory and **explicitly mocked** BLE. Set `BIOSCOPE_CHROME` to a browser executable or `BIOSCOPE_BASE_URL` to another local URL if needed. It uses debugger port 9336 and saves screenshots under `.qa/final-browser/`.

Samples and three reconstruction buffers have fixed capacity (20,002 records); source history is time-pruned and capped. One acquisition-first animation scheduler keeps all panels aligned, caches grids and stops on pause; readouts refresh around 10 Hz. Rendering targets ~60 FPS on capable hardware. Dense 20,000-point/filter/comparison views and background tabs can reduce refresh; sampling remains timestamp-based. Extrema and RMS are numerical estimates, not exact analytical or laboratory measurements.

The ESP32-C3 firmware and I²C scanner build with Arduino-ESP32 4.0.0. The classic reference guide records the original ESP32 builds with Arduino-ESP32 3.3.11. Physical I²C, BLE radio operation, sampling jitter, and converter performance require verification on the bench.

## Source layout

- `src/components/`: instrument UI, Canvas rendering, ADC/DAC education, hardware panel and controls.
- `src/pages/`, `src/navigation/`, `src/context/`: journal/laboratory pages, accessible History navigation and persistent shared acquisition session.
- `src/pages/laboratory/`, `src/components/laboratory/`: dedicated experiment compositions, shared instrument primitives, readout formatting and technical tables. Scientific transfer functions are not duplicated here.
- `src/styles/journal.css`: warm paper palette, editorial typography, shared page foundations, navigation and responsive layouts. System serif, sans and monospace fonts keep the site self-contained.
- `src/core/signal/`, `src/core/adc/`, `src/core/dac/`: reusable signal/timing, quantization and reconstruction mathematics.
- `src/services/bluetooth/`: strict packet/calibration parser and typed GATT transport.
- `src/hooks/`, `src/utils/`: acquisition/readout lifecycles and shared frame scheduler.
- `src/types/`, `src/config/`: shared contracts and defaults.
- `tests/`, `firmware/`: automated checks, ESP32-C3 and classic ESP32 sketches, and a standalone I²C scanner.
