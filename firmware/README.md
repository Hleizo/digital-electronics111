# BioScope ESP32-C3 hardware guide

- [ESP32-C3 Arduino sketch](BioScopeESP32C3/BioScopeESP32C3.ino) for the PCF8591 and MAX30102
- [Standalone I²C scanner](BioScopeI2CScanner/BioScopeI2CScanner.ino)
- [Classic ESP32 reference sketch and guide](BioScopeESP32/README.md)

## Identify the board and modules

The connected board was verified as an ESP32-C3 with native USB. Its exact breakout vendor and revision are unconfirmed. An I²C probe of the assembled board found both modules with **GPIO5 for SDA** and **GPIO6 for SCL**. The sketch and scanner use these GPIO numbers. Match the **5**, **6**, **3.3/3V3**, and **G/GND** labels to your board's pinout before wiring. Update `SDA_PIN` and `SCL_PIN` in both sketches if you move the wires. On the C3, GPIO2, GPIO8, and GPIO9 are strapping pins, and native USB uses GPIO18 and GPIO19. [SuperMini reference pinout](https://dl.artronshop.co.th/ESP32-C3%20SuperMini%20datasheet.pdf#page=2), [Espressif ESP32-C3 GPIO reference](https://docs.espressif.com/projects/esp-idf/en/latest/esp32c3/api-reference/peripherals/gpio.html)

The optical board marked **HW-605** is consistent with a **MAX30102 red/infrared PPG breakout**. Confirm the seller's part listing and the exposed **VCC/VIN**, **GND**, **SDA**, and **SCL** labels. The scanner should find 7-bit address **0x57**, and the main sketch checks **PART_ID = 0x15** and reads back the configuration. Related MAX3010x parts share that address and ID, so the check confirms family compatibility. Module provenance or component marking is needed for positive identification. The bench setup reads optical intensity and provides no ECG, heart-rate, or oxygen-saturation result. [Analog Devices MAX30102 datasheet](https://www.analog.com/media/en/technical-documentation/data-sheets/max30102.pdf), [SparkFun MAX3010x library](https://github.com/sparkfun/SparkFun_MAX3010x_Sensor_Library)

## Wire the shared I²C bus

Unplug USB while making connections. Read the printed labels on the two breakouts because header order and power circuits vary by revision.

| Connection | ESP32-C3 / bench | PCF8591 module | HW-605 breakout |
| --- | --- | --- | --- |
| Ground | **GND** and breadboard ground rail | **GND**. Use common ground for **AGND** if independently exposed. | **GND** |
| Module power | **3V3** breadboard rail | **VCC**. If **VREF** is exposed and independent, connect it to the 3.3 V rail for this setup. | **VCC/VIN** only for a breakout verified to accept 3.3 V on that pin and support a 3.3 V host bus. |
| Shared data | **GPIO5** (`SDA_PIN`) | **SDA** | **SDA** on the 3.3 V side |
| Shared clock | **GPIO6** (`SCL_PIN`) | **SCL** | **SCL** on the 3.3 V side |
| Analog input | Jumper to GND, then to 3V3 for an endpoint check, or the wiper of a 10 kΩ pot between GND and 3V3 | **AIN0** by default (`PCF_INPUT_CHANNEL = 0`) | — |
| Physical DAC output | Optional high-impedance meter or oscilloscope input, with probe ground on the shared rail | The existing loopback connects **AOUT → 1 kΩ → AIN2**, with **100 nF from AIN2 to GND**. The sketch enables this readback by default. Set `ENABLE_DAC_LOOPBACK = false` on builds without that connection. | — |
| Optional optical pins | Leave unconnected | — | **INT** and any **IRD/RD** or other extra pads. Firmware polls the FIFO. |

- Power the PCF8591 breakout at **3.3 V** and use a **100 kHz** bus. The PCF8591 chip supports 2.5–6 V, but a module powered at 5 V may pull SDA and SCL to 5 V. Keep the ESP32-C3 side pulled up to 3.3 V. [NXP PCF8591 datasheet](https://www.nxp.com/docs/en/data-sheet/PCF8591.pdf)
- The bare MAX30102 requires **1.8 V logic supply** and a separate **3.3 V LED supply**. Confirm that your HW-605 supplies the sensor rails and supports the host-side voltage. If the breakout exposes only a 1.8 V bus, use a bidirectional I²C level shifter with the appropriate pull-ups on each side. Verify the breakout's regulator and pull-up wiring before tying it to the shared bus. With the modules powered individually, a meter can help identify their idle SDA/SCL pull-up voltage. For the assembled ESP32-C3 bus, both lines should idle near 3.3 V. If the bus has no pull-ups, add one pair of about 4.7 kΩ to 3V3 on the host side. [MAX30102 power and I²C specifications](https://www.analog.com/media/en/technical-documentation/data-sheets/max30102.pdf)
- The PCF8591 responds at **0x48** with A2/A1/A0 low. If the scanner finds it at **0x49–0x4F**, verify the address straps and update `PCF_ADDRESS`. Straps A0/A1/A2 set the bus address. Analog input labels AIN0–AIN3 select conversion channels.
- Input jumpers often connect board-mounted light, temperature, or trim-pot components. Remove the jumper for the channel you will drive externally and for the loopback channel if it has a jumper. Match the board layout or test each component's response across all four channels. Select the confirmed input in the Hardware page. Keep AIN2 dedicated to AOUT when using loopback. Some modules have an LED load on AOUT, which can affect the output. [Example module with different trim-pot wiring](https://docs.sunfounder.com/projects/umsk/en/latest/02_arduino/uno_lesson10_pcf8591.html)
- Use a defined analog input between AGND and VREF for the analog demo. For the default sketch, `PCF_REFERENCE_MV = 3300` assumes the module ties VREF to VCC and AGND to GND. If you have a meter, enter the measured VREF-to-AGND value in millivolts. The browser still labels the converted voltage as an estimate.

## Install Arduino IDE and upload on the programming laptop

1. Install **Arduino IDE 2**. In **File → Preferences → Additional Boards Manager URLs** add this stable Espressif index. [Arduino IDE download](https://www.arduino.cc/en/software), [Espressif installation guide](https://docs.espressif.com/projects/arduino-esp32/en/latest/installing.html)

   ```text
   https://espressif.github.io/arduino-esp32/package_esp32_index.json
   ```

2. Open **Tools → Board → Boards Manager**. Search for **esp32 by Espressif Systems** and use version **4.0.0**. Keep that version if it is already installed. The C3 sketch uses the BLE API bundled with Arduino-ESP32.
3. Open **Sketch → Include Library → Manage Libraries**. Install **SparkFun MAX3010x Pulse and Proximity Sensor Library**, version **1.1.2**, by SparkFun Electronics. It provides `MAX30105.h` for the MAX30102. The core supplies `Wire` and BLE. The scanner needs only the board core. [SparkFun library instructions](https://learn.sparkfun.com/tutorials/max30105-particle-and-pulse-ox-sensor-hookup-guide/using-the-sparkfun-max30105-arduino-library)
4. Connect the C3 using a USB data cable. For the likely 4 MB SuperMini, choose **Tools → Board → esp32 → ESP32C3 Dev Module**, **Tools → USB CDC On Boot → Enabled**, and the default **4 MB** flash and partition settings. Choose the board's new **Tools → Port**. Use **USB CDC On Boot → Disabled** on a model whose USB connector uses a separate USB-to-UART bridge for Serial.
5. Open [BioScopeI2CScanner.ino](BioScopeI2CScanner/BioScopeI2CScanner.ino), confirm its GPIOs, and click **Upload**. Open **Tools → Serial Monitor**, select **115200 baud** and **No line ending**, and press **RST** if you missed startup output. The scanner repeats every three seconds. With both default-address modules connected, expect **0x48** and **0x57**. For a missing address, verify power and the pin labels, then scan each module by itself.
6. Open [BioScopeESP32C3.ino](BioScopeESP32C3/BioScopeESP32C3.ino) and check the top-of-file GPIO, address, analog channel, reference, and loopback settings. Click **Verify**, then **Upload**. Keep the sketch in a folder named `BioScopeESP32C3` when opening it directly in Arduino IDE. If native USB upload cannot connect, hold **BOOT**, tap **RST**, release **BOOT**, select the newly enumerated port, and retry. Tap **RST** after flashing if needed.
7. Open **Tools → Serial Plotter** at **115200 baud**. The board starts in PPG mode and streams `RED` and `IR`. To change modes with BLE disconnected, close the Plotter and use **Serial Monitor** to send **1** for `ADC` and `DAC`, **2** for PPG, or **3** for PPG-to-DAC. Both optical modes plot `RED` and `IR`. Close the Monitor before reopening the Plotter. For startup and I²C diagnostic text, set `SERIAL_DIAGNOSTICS = true` and upload again. [Arduino Serial Plotter guide](https://docs.arduino.cc/software/ide-v2/tutorials/ide-v2-serial-plotter/)

With BLE disconnected, Serial Monitor also accepts `a`, `b`, `c`, and `d` to select AIN0 through AIN3. Send `s` for a continuous scan of all four inputs with DAC drive off. Send any mode or channel command to leave the scan. To map an onboard control, move the potentiometer with lighting held steady, then cover and uncover the light sensor with the potentiometer held steady. Compare which codes respond in each capture.

### Windows board package paths with spaces

If Arduino-ESP32 4.0.0 stops at **Linking everything together** with an error that names a truncated Windows profile path, launch Arduino IDE with a short path to the installed board packages. Close Arduino IDE first, choose an unused drive letter such as `R:`, and run these PowerShell commands.

```powershell
subst R: "$env:LOCALAPPDATA\Arduino15"
$env:ARDUINO_DIRECTORIES_DATA = 'R:\'
& "$env:ProgramFiles\Arduino IDE\Arduino IDE.exe"
```

Verify and upload normally in that IDE window. After closing Arduino IDE, remove the temporary drive mapping with `subst R: /D` and close the PowerShell session. [Arduino-ESP32 4.0.0 Windows link recipe](https://github.com/espressif/arduino-esp32/blob/4.0.0/platform.txt)

## Demonstrate on the teammate's laptop

1. Plug the already programmed C3 into a USB port for power. Turn on Bluetooth on the laptop, and close any other browser tab or app already connected to the board.
2. Open [BioScope Hardware](https://hleizo.github.io/digital-electronics111/hardware/) in a supported desktop **Chrome** or **Edge** window. Click **Connect ESP32** and choose **BioScope-ESP32-C3** in the browser's Bluetooth chooser. The public page requires no sign-in. Your teammate only needs the browser, a Bluetooth adapter, and the powered board. [Chrome Web Bluetooth guide](https://developer.chrome.com/docs/capabilities/bluetooth)
3. Choose **PCF8591 ADC/DAC**, then choose **PCF8591 input channel**. The **Active source** label reports the channel acknowledged by the board. The firmware copies each ADC code to the DAC, so equal codes overlap on the plot. **Predicted AOUT** is calculated from the command. **AOUT loopback ADC** and **Measured AOUT estimate** come from the physical loopback when available. Selecting the loopback pin as the ADC source disables DAC drive to prevent feedback.
4. Choose **MAX30102 live PPG** in **Acquisition mode**. Rest a finger lightly and steadily on the optical sensor. Watch **Red PPG** and **Infrared PPG** in optical counts. **PPG vertical scale** defaults to the visible samples and also supports the full sensor range. Live hardware acquisition follows the BLE connection across routes. The Hardware page displays the optical traces.
5. Choose **PPG to PCF8591 DAC** to drive the PCF8591 AOUT from changes in infrared intensity. Look for the DAC code and, when wired and enabled, the physical loopback trace. **Disconnect ESP32** releases BLE. Select **Simulation** and open **Signal** to run the existing educational instruments.

For local development or bench troubleshooting, run `npm ci`, `npm run build`, and `npm run preview -- --host localhost` in the project folder on the laptop running Chrome. Open `http://localhost:4173/hardware`. The live demonstration can run from a public HTTPS host without a local process, Arduino IDE, or VS Code.

| Where the connection stops | Check |
| --- | --- |
| Device discovery | Use HTTPS or localhost and a supported browser with Bluetooth on. If **Connect ESP32** shows no matching device, try **Scan all BLE devices** and look for **BioScope-ESP32-C3**. Check the advertising name in Serial. A different name can indicate a different sketch is running. |
| BLE connection | Bring the board near the laptop, disconnect other clients, and try the chooser again. |
| Service discovery or firmware metadata | Verify the sketch and selected device name. Reconnect after resetting the board to load the correct GATT service. |
| Notification subscription | Verify the matching sketch is advertising and reconnect. The Hardware page reports when the browser has subscribed. With firmware diagnostics enabled, Serial also shows `notifications=subscribed`. |
| Sensor initialization or I²C transfer | Check the PCF8591/MAX30102 status on the Hardware page or enable firmware diagnostics. The standalone I²C scanner can verify which devices answer. Reset the board after correcting the wiring. |
| Sample reception | Check the selected mode and the periodic Serial readings. A missing sensor, invalid packets, or interrupted notifications can leave the last capture frozen. |

## Acquisition and BLE protocol

| Mode ID | Source and nominal rate | Physical DAC behavior |
| --- | --- | --- |
| 1 | PCF8591 single-ended ADC, **100 Sa/s**, 0–255 | Firmware discards the stale first ADC byte, sends the real next conversion, and copies that 8-bit code to AOUT. |
| 2 | MAX30102 red and IR, **25 FIFO records/s**, 18-bit counts | Red/IR at 100 sensor samples/s with four-sample averaging, 411 µs pulse width, 16384 nA ADC range and LED amplitude `0x3F`. PCF8591 AOUT disabled. |
| 3 | Same MAX30102 acquisition as mode 2 | Firmware estimates a slowly varying IR baseline and writes `clamp(trunc(128 + (IR - baseline) / 8), 0, 255)` to AOUT. |

BLE advertises during sensor startup. The firmware retries any sensor that fails initialization once a second. The MAX30102 stays active after initialization with FIFO rollover enabled. The firmware drains complete red/IR records continuously so fresh records are available when switching between modes. In mode 3 the baseline starts at the first IR sample and updates by `baseline += (IR - baseline) / 20`. The browser still receives the unmodified red/IR counts. When loopback is enabled, the firmware waits 2 ms after writing the DAC before reading AIN2 and discards the stale first conversion. The browser estimates voltage from the measured loopback code using `code × VREF / 256`. [NXP transfer and settling specifications](https://www.nxp.com/docs/en/data-sheet/PCF8591.pdf), [MAX30102 FIFO and timing specifications](https://www.analog.com/media/en/technical-documentation/data-sheets/max30102.pdf)

| GATT item | UUID | Operation |
| --- | --- | --- |
| Service | `9d2f0001-7d9a-4b6f-8c20-1a5d3e700001` | In advertising payload |
| Data | `9d2f0002-7d9a-4b6f-8c20-1a5d3e700001` | Notify |
| Metadata | `9d2f0003-7d9a-4b6f-8c20-1a5d3e700001` | Read UTF-8 JSON |
| Acquisition control | `9d2f0004-7d9a-4b6f-8c20-1a5d3e700001` | Acknowledged write of one byte. Values `1`–`3` select a mode. Values `0x10`–`0x13` select AIN0–AIN3 and activate analog mode. When metadata advertises `disconnectCommand`, `0x20` asks the board to release the current BLE link. |
| Sensor status | `9d2f0005-7d9a-4b6f-8c20-1a5d3e700001` | Read four bytes in order `[mode, epoch, PCF health, MAX health]`. Health 0 means missing, 1 initialization failed, 2 ready, and 3 I²C transfer failed. |
| Input and sensor status | `9d2f0006-7d9a-4b6f-8c20-1a5d3e700001` | With `pcf.channelSelection` available, read the four status bytes followed by the active PCF8591 channel. |

Firmware metadata examples use the actual addresses, rates, reference, and loopback selection compiled into the flash image.

```json
{"version":2,"board":"esp32-c3","disconnectCommand":true,"pcf":{"address":72,"bits":8,"inputChannel":0,"loopbackChannel":2,"referenceMv":3300,"sampleRateHz":100,"channelSelection":true},"ppg":{"address":87,"bits":18,"sampleRateHz":25,"countsPerDacCode":8,"baselineSamples":20}}
```

On Arduino-ESP32 4.x, the optional `disconnectCommand` field lets **Disconnect ESP32** request release of the radio link before the browser closes its GATT session. After disconnection, the firmware restarts advertising from its main loop and retries a failed start.

The notification header has a little-endian uint16 first sample sequence at bytes 0–1, a record count at byte 2, and the mode in bits 0–1 and six-bit capture epoch in bits 2–7 of byte 3. The sequence wraps at 65,536, and timestamps use sequence position and the mode's reported rate. Changing the mode or input advances the epoch and starts a new capture.

| Mode | Records per notification | Layout per record |
| --- | --- | --- |
| 1 | 1–4 | `[ADC code, written DAC code, loopback ADC code, DAC flags]` |
| 2 | 1–2 | Three little-endian bytes per optical channel, red then IR. Bits 0–17 contain the count. |
| 3 | 1–2 | Same optical payload with two more bytes for written DAC and loopback ADC. Red word bits 18–19 carry the DAC flags. |

Flag bit 0 marks an acknowledged DAC write. Bit 1 marks a successful independent loopback conversion. Fields with clear validity flags are discarded. At full batches, nominal notification rates are 25 Hz in mode 1 and 12.5 Hz in modes 2 and 3. Packets are at most 20 bytes. Sequence gaps can come from the acquisition or BLE. On FIFO overflow the firmware discards the buffer and leaves a gap, which can understate losses when the FIFO error counter saturates. Reconnect after an outage of 32,768 nominal slots or more so the uint16 ordering can restart.

## Verification

Build target **`esp32:esp32:esp32c3:CDCOnBoot=cdc`**, Arduino CLI **1.6.0**, Arduino-ESP32 **4.0.0**, SparkFun MAX3010x **1.1.2**.

```sh
arduino-cli compile --fqbn esp32:esp32:esp32c3:CDCOnBoot=cdc --warnings all firmware/BioScopeESP32C3
arduino-cli compile --fqbn esp32:esp32:esp32c3:CDCOnBoot=cdc --warnings all firmware/BioScopeI2CScanner
```

Both sketches compiled with core 4.0.0. The BioScope flash was verified on COM5. Chrome selected all four inputs and confirmed AOUT readback on the driving channels. Simultaneous COM5 and BLE captures matched for 252 consecutive ADC/DAC pairs and 206 consecutive red/IR pairs. PPG continued streaming across Hardware, Signal Studio, and ADC. Chrome rediscovered the service after disconnect and resumed optical notifications on three consecutive reconnects.

In a separate test on the same wiring, AIN3 held code 136 across 142 physical reads. With the DAC stepped through six levels, the corresponding AIN2 loopback medians ranged from 81 to 191 counts. Red and IR counts responded when their LEDs were stepped independently. The onboard potentiometer and light sensor channel assignments and a finger-contact pulse remain unverified. The automated browser suite uses separate software BLE fixtures.
