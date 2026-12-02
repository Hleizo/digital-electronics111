#include <Arduino.h>
#include <Wire.h>
#include <MAX30105.h>  // SparkFun MAX3010x library, also supports MAX30102.
#include <esp_arduino_version.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>
#else
#include <BLEDevice.h>
#include <BLEServer.h>
#if defined(CONFIG_BLUEDROID_ENABLED)
#include <BLE2902.h>
#endif
#endif
#include <atomic>

#if !CONFIG_IDF_TARGET_ESP32C3
#error "Select an ESP32-C3 board, such as ESP32C3 Dev Module."
#endif

// Check the actual board silkscreen before wiring. These are GPIO numbers.
constexpr int SDA_PIN = 5;
constexpr int SCL_PIN = 6;
constexpr uint8_t PCF_ADDRESS = 0x48;
constexpr uint8_t PCF_INPUT_CHANNEL = 0;
constexpr uint16_t PCF_REFERENCE_MV = 3300;  // Assumes VREF=3.3 V and AGND=GND.
constexpr bool ENABLE_DAC_LOOPBACK = true; // Existing AOUT -> 1 kΩ -> AIN2, with 100 nF to GND.
constexpr uint8_t LOOPBACK_CHANNEL = 2;
constexpr bool SERIAL_DIAGNOSTICS = false; // Enable text diagnostics in place of Serial Plotter output.

namespace BioScope {
constexpr char DEVICE_NAME[] = "BioScope-ESP32-C3";
constexpr char SERVICE_UUID[] = "9d2f0001-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char DATA_UUID[] = "9d2f0002-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char METADATA_UUID[] = "9d2f0003-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char CONTROL_UUID[] = "9d2f0004-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char STATUS_UUID[] = "9d2f0005-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char INPUT_STATUS_UUID[] = "9d2f0006-7d9a-4b6f-8c20-1a5d3e700001";
constexpr uint32_t I2C_CLOCK_HZ = 100000; // PCF8591 uses standard-mode I2C.
constexpr uint8_t MAX_ADDRESS = 0x57;
constexpr uint8_t MAX_FIFO_OVERFLOW = 0x05;
constexpr uint8_t MAX_FIFO_CONFIG = 0x08;
constexpr uint8_t MAX_LED_RED = 0x0c;
constexpr uint8_t MAX_PART_ID = 0xff;
constexpr uint8_t PCF_DAC_ENABLE = 0x40;
constexpr uint16_t ANALOG_SAMPLE_RATE_HZ = 100;
constexpr uint16_t PPG_SENSOR_RATE_HZ = 100;
constexpr uint8_t PPG_FIFO_AVERAGE = 4;
constexpr uint16_t PPG_SAMPLE_RATE_HZ = PPG_SENSOR_RATE_HZ / PPG_FIFO_AVERAGE;
constexpr uint8_t PPG_FIFO_DEPTH = 32;
constexpr uint32_t ANALOG_INTERVAL_US = 1000000UL / ANALOG_SAMPLE_RATE_HZ;
constexpr uint32_t PPG_POLL_INTERVAL_US = 5000;
constexpr uint32_t SENSOR_RETRY_MS = 1000;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
constexpr uint32_t ADVERTISING_RETRY_MS = 250;
constexpr uint8_t DISCONNECT_COMMAND = 0x20;
#endif
constexpr uint8_t PPG_LED_CURRENT = 0x3f;
constexpr uint16_t PPG_PULSE_WIDTH_US = 411;
constexpr uint16_t PPG_ADC_RANGE_NA = 16384;
constexpr uint16_t PPG_BASELINE_SAMPLES = 20;
constexpr uint16_t PPG_COUNTS_PER_DAC_CODE = 8;
constexpr uint32_t DAC_SETTLE_MS = 2;
constexpr uint8_t DAC_VALID = 1;
constexpr uint8_t LOOPBACK_VALID = 2;
constexpr uint8_t ANALOG_BATCH_SIZE = 4;
constexpr uint8_t PPG_BATCH_SIZE = 2;
constexpr uint8_t INPUT_COMMAND_BASE = 0x10;
constexpr uint8_t PCF_CHANNEL_COUNT = 4;
constexpr uint32_t INPUT_SCAN_MS = 50;

static_assert(SDA_PIN != SCL_PIN, "SDA and SCL must be separate GPIOs");
static_assert(PCF_ADDRESS >= 0x48 && PCF_ADDRESS <= 0x4f, "Check the PCF8591 address straps");
static_assert(PCF_INPUT_CHANNEL <= 3 && LOOPBACK_CHANNEL <= 3, "PCF8591 channels are AIN0 through AIN3");
static_assert(!ENABLE_DAC_LOOPBACK || PCF_INPUT_CHANNEL != LOOPBACK_CHANNEL, "Use a dedicated loopback input");
static_assert(PCF_REFERENCE_MV > 0 && PCF_REFERENCE_MV <= 6000, "Check PCF8591 reference voltage");

enum Mode : uint8_t { Analog = 1, Ppg = 2, PpgDac = 3 };
enum SensorHealth : uint8_t { Missing = 0, InitFailed = 1, Ready = 2, TransferFailed = 3 };
constexpr Mode STARTUP_MODE = Ppg;

// SparkFun's FIFO API does not surface failed or short Wire transfers.
// Track them at the bus so a partial FIFO read can never become a measurement.
class SensorWire : public TwoWire {
public:
  SensorWire() : TwoWire(0) {}
  using TwoWire::endTransmission;
  using TwoWire::requestFrom;
  void startCheckedTransfer() { transferOk = true; }
  bool succeeded() const { return transferOk; }

  uint8_t endTransmission(bool stop) override {
    const uint8_t result = TwoWire::endTransmission(stop);
    if (result != 0) transferOk = false;
    return result;
  }

  size_t requestFrom(uint8_t address, size_t length, bool stop) override {
    const size_t received = TwoWire::requestFrom(address, length, stop);
    if (received != length) transferOk = false;
    return received;
  }

private:
  bool transferOk = true;
};

SensorWire sensorBus;
MAX30105 optical;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
BLECharacteristic dataCharacteristic;
BLECharacteristic statusCharacteristic;
BLECharacteristic inputStatusCharacteristic;
BLEAdvertising advertising;
uint32_t lastAdvertisingAttempt = 0;
#else
BLECharacteristic *dataCharacteristic = nullptr;
BLECharacteristic *statusCharacteristic = nullptr;
BLECharacteristic *inputStatusCharacteristic = nullptr;
#endif
std::atomic<bool> connected{false};
std::atomic<bool> subscribed{false};
std::atomic<bool> restartAdvertising{false};
std::atomic<uint8_t> requestedControl{0};
uint32_t lastPublishedStatus = UINT32_MAX;
Mode mode = STARTUP_MODE;
uint8_t epoch = 0;
uint8_t inputChannel = PCF_INPUT_CHANNEL;
bool scanningInputs = false;
uint32_t lastInputScanAt = 0;
SensorHealth pcf = Missing;
SensorHealth maxSensor = Missing;
bool i2cReady = false;
uint32_t lastSensorRetryAt = 0;
uint32_t nextAnalogAt = 0;
uint32_t lastPpgPoll = 0;
uint32_t lastDiagnosticAt = 0;
uint32_t acquired = 0;
uint32_t lostSlots = 0;
uint32_t notifyCalls = 0;
uint16_t sequence = 0;
uint8_t batchCount = 0;
uint8_t packet[20] = {};
bool haveSample = false;
uint8_t lastAdc = 0;
uint32_t lastRed = 0;
uint32_t lastIr = 0;
float irBaseline = 0;
bool haveBaseline = false;

struct DacResult {
  uint8_t code = 0;
  uint8_t readback = 0;
  uint8_t flags = 0;
};
DacResult lastDac;

void publishStatus() {
  const uint32_t status = uint32_t(mode) | uint32_t(epoch) << 8 | uint32_t(pcf) << 16 | uint32_t(maxSensor) << 24;
  if (!statusCharacteristic || status == lastPublishedStatus) return;
  // The extended characteristic reports the input atomically with the capture epoch.
  const uint8_t value[] = {uint8_t(mode), epoch, uint8_t(pcf), uint8_t(maxSensor), inputChannel};
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  statusCharacteristic.setValue(value, 4);
  inputStatusCharacteristic.setValue(value, sizeof(value));
#else
  statusCharacteristic->setValue(value, 4);
  inputStatusCharacteristic->setValue(value, sizeof(value));
#endif
  lastPublishedStatus = status;
}

void onBleConnected() {
  subscribed.store(false);
  connected.store(true);
}

void onBleDisconnected() {
  subscribed.store(false);
  requestedControl.store(0);
  connected.store(false);
  restartAdvertising.store(true);
}

void requestControl(uint8_t command) {
  if ((command >= Analog && command <= PpgDac) ||
      (command >= INPUT_COMMAND_BASE && command < INPUT_COMMAND_BASE + PCF_CHANNEL_COUNT)) requestedControl.store(command);
}

#if ESP_ARDUINO_VERSION_MAJOR < 4
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override {
    onBleConnected();
  }
  void onDisconnect(BLEServer *) override {
    onBleDisconnected();
  }
};

#if defined(CONFIG_NIMBLE_ENABLED)
// Arduino-ESP32 uses NimBLE on the C3. Its CCCD is managed by the stack.
class SubscriptionCallbacks : public BLECharacteristicCallbacks {
  void onSubscribe(BLECharacteristic *, ble_gap_conn_desc *, uint16_t subscription) override {
    subscribed.store((subscription & 1) != 0);
  }
};
#else
class SubscriptionCallbacks : public BLEDescriptorCallbacks {
  void onWrite(BLEDescriptor *descriptor) override {
    subscribed.store(static_cast<BLE2902 *>(descriptor)->getNotifications());
  }
};
#endif

class ControlCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *characteristic) override {
    if (characteristic->getLength() == 1) requestControl(characteristic->getData()[0]);
  }
};
#endif

bool responds(uint8_t address) {
  sensorBus.beginTransmission(address);
  return sensorBus.endTransmission() == 0;
}

void scanBus() {
  Serial.printf("I2C scan on GPIO%d/GPIO%d at %lu Hz\n", SDA_PIN, SCL_PIN, static_cast<unsigned long>(I2C_CLOCK_HZ));
  bool found = false;
  for (uint8_t address = 0x08; address <= 0x77; ++address) {
    if (!responds(address)) continue;
    Serial.printf("  Found 0x%02X%s\n", address, address == PCF_ADDRESS ? " (configured PCF8591 address)" :
                                        address == MAX_ADDRESS ? " (MAX3010x address)" : "");
    found = true;
  }
  if (!found) Serial.println("  No I2C devices responded.");
}

bool selectPcfChannel(uint8_t channel, bool dacEnabled) {
  sensorBus.beginTransmission(PCF_ADDRESS);
  sensorBus.write(channel | (dacEnabled ? PCF_DAC_ENABLE : 0));
  return sensorBus.endTransmission() == 0;
}

bool readPcf(uint8_t channel, bool dacEnabled, uint8_t &code) {
  if (!selectPcfChannel(channel, dacEnabled) || sensorBus.requestFrom(PCF_ADDRESS, size_t(2)) != 2) return false;
  sensorBus.read(); // PCF8591 returns the preceding conversion first.
  code = static_cast<uint8_t>(sensorBus.read());
  return true;
}

bool writePcfDac(uint8_t code) {
  sensorBus.beginTransmission(PCF_ADDRESS);
  sensorBus.write(PCF_DAC_ENABLE | inputChannel);
  sensorBus.write(code);
  return sensorBus.endTransmission() == 0;
}

bool readOpticalRegisters(uint8_t reg, uint8_t *bytes, size_t count) {
  sensorBus.beginTransmission(MAX_ADDRESS);
  sensorBus.write(reg);
  if (sensorBus.endTransmission(false) != 0 || sensorBus.requestFrom(MAX_ADDRESS, count) != count) return false;
  for (size_t index = 0; index < count; ++index) bytes[index] = static_cast<uint8_t>(sensorBus.read());
  return true;
}

SensorHealth initializePcf() {
  if (!responds(PCF_ADDRESS)) return Missing;
  uint8_t testCode;
  return readPcf(inputChannel, false, testCode) ? Ready : InitFailed;
}

SensorHealth initializeOptical() {
  if (!responds(MAX_ADDRESS)) return Missing;
  uint8_t partId = 0;
  if (!readOpticalRegisters(MAX_PART_ID, &partId, 1)) return InitFailed;
  if (SERIAL_DIAGNOSTICS) {
    Serial.printf("MAX3010x PART_ID=0x%02X (MAX30102 expects 0x15; shared with some family members)\n", partId);
  }
  if (partId != 0x15 || !optical.begin(sensorBus, I2C_CLOCK_HZ, MAX_ADDRESS)) return InitFailed;
  optical.setup(PPG_LED_CURRENT, PPG_FIFO_AVERAGE, 2, PPG_SENSOR_RATE_HZ, PPG_PULSE_WIDTH_US, PPG_ADC_RANGE_NA);
  uint8_t configuration[3], amplitudes[2];
  if (!readOpticalRegisters(MAX_FIFO_CONFIG, configuration, sizeof(configuration)) ||
      !readOpticalRegisters(MAX_LED_RED, amplitudes, sizeof(amplitudes))) return InitFailed;
  if (SERIAL_DIAGNOSTICS) {
    Serial.printf("MAX3010x registers FIFO=0x%02X MODE=0x%02X SPO2=0x%02X LED_RED=0x%02X LED_IR=0x%02X\n",
      configuration[0], configuration[1], configuration[2], amplitudes[0], amplitudes[1]);
  }
  // Average four with rollover enabled, active red+IR, 16384 nA, 100 Hz, 411 µs.
  if ((configuration[0] & 0xf0) != 0x50 || (configuration[1] & 0xc7) != 0x03 ||
      (configuration[2] & 0x7f) != 0x67 || amplitudes[0] != PPG_LED_CURRENT ||
      amplitudes[1] != PPG_LED_CURRENT) return InitFailed;
  return Ready;
}

const char *healthLabel(SensorHealth health) {
  switch (health) {
    case Missing: return "missing";
    case InitFailed: return "init failed";
    case Ready: return "ready";
    case TransferFailed: return "I2C transfer failed";
  }
  return "unknown";
}

bool initialized(SensorHealth health) {
  return health == Ready || health == TransferFailed;
}

void retrySensorInitialization() {
  if (!i2cReady || (initialized(pcf) && initialized(maxSensor))) return;
  const uint32_t now = millis();
  if (now - lastSensorRetryAt < SENSOR_RETRY_MS) return;
  lastSensorRetryAt = now;

  if (!initialized(maxSensor)) {
    maxSensor = initializeOptical();
    if (SERIAL_DIAGNOSTICS && maxSensor == Ready) Serial.println("MAX30102 ready after I2C retry.");
  }
  if (!initialized(pcf)) {
    pcf = initializePcf();
    if (pcf == Ready) {
      nextAnalogAt = micros() + ANALOG_INTERVAL_US;
      if (SERIAL_DIAGNOSTICS) Serial.println("PCF8591 ready after I2C retry.");
    }
  }
}

bool analogDacEnabled() {
  return !ENABLE_DAC_LOOPBACK || inputChannel != LOOPBACK_CHANNEL;
}

void setMode(Mode next) {
  scanningInputs = false;
  mode = next;
  epoch = (epoch + 1) & 0x3f;
  sequence = 0;
  batchCount = 0;
  haveSample = false;
  haveBaseline = false;
  if (initialized(pcf) && (mode == Ppg || (mode == Analog && !analogDacEnabled())) &&
      !selectPcfChannel(inputChannel, false)) pcf = TransferFailed;
  nextAnalogAt = micros() + ANALOG_INTERVAL_US;
  publishStatus();
  if (SERIAL_DIAGNOSTICS) Serial.printf("Acquisition mode %u, epoch %u\n", mode, epoch);
}

void setAnalogInput(uint8_t channel) {
  if (mode == Analog && channel == inputChannel && !scanningInputs) return;
  inputChannel = channel;
  setMode(Analog);
}

void sendBatch() {
  if (!batchCount) return;
  if (connected.load() && subscribed.load()) {
    const uint8_t stride = mode == Analog ? 4 : mode == Ppg ? 6 : 8;
    packet[2] = batchCount;
    const size_t length = 4 + stride * batchCount;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
    dataCharacteristic.notify(packet, length);
#else
    dataCharacteristic->setValue(packet, length);
    dataCharacteristic->notify();
#endif
    ++notifyCalls;
  }
  batchCount = 0;
}

void skipSlots(uint32_t count) {
  sendBatch();
  sequence += count;
  lostSlots += count;
}

void appendSample(const uint8_t *bytes, uint8_t stride, uint8_t batchSize) {
  if (connected.load() && subscribed.load()) {
    if (!batchCount) {
      packet[0] = uint8_t(sequence);
      packet[1] = uint8_t(sequence >> 8);
      packet[3] = uint8_t(epoch << 2) | mode;
    }
    memcpy(packet + 4 + stride * batchCount, bytes, stride);
    if (++batchCount == batchSize) sendBatch();
  } else {
    batchCount = 0;
  }
  ++sequence;
  ++acquired;
  haveSample = true;
}

void printPlotSample(const char *firstLabel, uint32_t first, const char *secondLabel, uint32_t second) {
  // Leave room for a complete line so an unread serial port cannot stall BLE.
  constexpr int MAX_LINE_BYTES = sizeof("RED:262143\tIR:262143\r\n") - 1;
  if (SERIAL_DIAGNOSTICS || Serial.availableForWrite() < MAX_LINE_BYTES) return;
  Serial.print(firstLabel);
  if (!secondLabel) { Serial.println(first); return; }
  Serial.print(first);
  Serial.print('\t');
  Serial.print(secondLabel);
  Serial.println(second);
}

void scanAnalogInputs() {
  const uint32_t now = millis();
  if (!initialized(pcf) || now - lastInputScanAt < INPUT_SCAN_MS) return;
  lastInputScanAt = now;
  uint8_t codes[PCF_CHANNEL_COUNT];
  for (uint8_t channel = 0; channel < PCF_CHANNEL_COUNT; ++channel) {
    if (!readPcf(channel, false, codes[channel])) { pcf = TransferFailed; return; }
  }
  pcf = Ready;
  if (Serial.availableForWrite() < int(sizeof("AIN0:255\tAIN1:255\tAIN2:255\tAIN3:255\r\n") - 1)) return;
  for (uint8_t channel = 0; channel < PCF_CHANNEL_COUNT; ++channel) {
    Serial.print("AIN");
    Serial.print(channel);
    Serial.print(':');
    Serial.print(codes[channel]);
    if (channel + 1 < PCF_CHANNEL_COUNT) Serial.print('\t');
  }
  Serial.println();
}

DacResult driveDac(uint8_t code) {
  DacResult result;
  if (!initialized(pcf)) return result;
  if (!writePcfDac(code)) {
    pcf = TransferFailed;
    return result;
  }
  pcf = Ready;
  result.code = code;
  result.flags = DAC_VALID;
  if (ENABLE_DAC_LOOPBACK) {
    delay(DAC_SETTLE_MS); // Allow the wired RC loopback to settle before AIN2 conversion.
    if (readPcf(LOOPBACK_CHANNEL, true, result.readback)) result.flags |= LOOPBACK_VALID;
    else pcf = TransferFailed;
  }
  return result;
}

void sampleAnalog() {
  if (!initialized(pcf)) return;
  const uint32_t now = micros();
  if (static_cast<int32_t>(now - nextAnalogAt) < 0) return;
  const uint32_t missed = (now - nextAnalogAt) / ANALOG_INTERVAL_US;
  if (missed) skipSlots(missed);
  nextAnalogAt += (missed + 1) * ANALOG_INTERVAL_US;
  const bool driveOutput = analogDacEnabled();
  if (!readPcf(inputChannel, driveOutput, lastAdc)) {
    pcf = TransferFailed;
    skipSlots(1);
    return;
  }
  pcf = Ready;
  lastDac = driveOutput ? driveDac(lastAdc) : DacResult{};
  const uint8_t record[] = {lastAdc, lastDac.code, lastDac.readback, lastDac.flags};
  appendSample(record, sizeof(record), ANALOG_BATCH_SIZE);
  if (lastDac.flags & DAC_VALID) printPlotSample("ADC:", lastAdc, "DAC:", lastDac.code);
  else if (!driveOutput) printPlotSample("ADC:", lastAdc, nullptr, 0);
}

uint8_t opticalDacCode(uint32_t ir) {
  if (!haveBaseline) {
    irBaseline = ir;
    haveBaseline = true;
  }
  irBaseline += (ir - irBaseline) / PPG_BASELINE_SAMPLES;
  const long code = static_cast<long>(128.0f + (ir - irBaseline) / PPG_COUNTS_PER_DAC_CODE);
  return static_cast<uint8_t>(constrain(code, 0L, 255L));
}

void appendPpgSample(uint32_t red, uint32_t infrared) {
  lastRed = red;
  lastIr = infrared;
  lastDac = mode == PpgDac ? driveDac(opticalDacCode(lastIr)) : DacResult{};
  // Red and IR are 18-bit counts in little-endian 24-bit words.
  // In PPG-to-DAC mode red's spare bits 18 and 19 carry DAC validity flags.
  const uint8_t record[] = {
    uint8_t(lastRed), uint8_t(lastRed >> 8), uint8_t((lastRed >> 16) | (lastDac.flags << 2)),
    uint8_t(lastIr), uint8_t(lastIr >> 8), uint8_t(lastIr >> 16),
    lastDac.code, lastDac.readback
  };
  appendSample(record, mode == PpgDac ? 8 : 6, PPG_BATCH_SIZE);
  printPlotSample("RED:", lastRed, "IR:", lastIr);
}

void sampleOptical() {
  if (!initialized(maxSensor)) return;
  const uint32_t now = micros();
  const uint32_t elapsed = now - lastPpgPoll;
  if (elapsed < PPG_POLL_INTERVAL_US) return;
  lastPpgPoll = now;

  sensorBus.startCheckedTransfer();
  if (elapsed >= PPG_FIFO_DEPTH * 1000000UL / PPG_SAMPLE_RATE_HZ) {
    // A long pause can hide a hardware FIFO wrap from the pointer difference.
    const uint8_t overflow = optical.readRegister8(MAX_ADDRESS, MAX_FIFO_OVERFLOW) & 0x1f;
    if (!sensorBus.succeeded()) {
      maxSensor = TransferFailed;
      return;
    }
    if (overflow) {
      optical.clearFIFO();
      maxSensor = sensorBus.succeeded() ? Ready : TransferFailed;
      if (maxSensor == Ready && mode != Analog) skipSlots(PPG_FIFO_DEPTH + overflow);
      haveBaseline = false;
      return;
    }
  }

  const uint16_t count = optical.check();
  const bool validTransfer = sensorBus.succeeded() && count < PPG_FIFO_DEPTH;
  maxSensor = validTransfer ? Ready : TransferFailed;
  if (!validTransfer || count != optical.available()) {
    // The library buffer can retain at most three unread records. Discard an
    // overrun or a short transfer as a batch, since sample alignment is uncertain.
    while (optical.available()) optical.nextSample();
    if (count && mode != Analog) skipSlots(validTransfer ? count : 1);
    haveBaseline = false;
    return;
  }
  while (optical.available()) {
    // SparkFun 1.1.2 stores a new record after the current tail.
    optical.nextSample();
    if (mode != Analog && !scanningInputs) appendPpgSample(optical.getFIFORed(), optical.getFIFOIR());
  }
}

String firmwareMetadata() {
  char value[300];
  char loopback[5] = "null";
  if (ENABLE_DAC_LOOPBACK) snprintf(loopback, sizeof(loopback), "%u", LOOPBACK_CHANNEL);
  snprintf(value, sizeof(value),
    "{\"version\":2,\"board\":\"esp32-c3\","
#if ESP_ARDUINO_VERSION_MAJOR >= 4
    "\"disconnectCommand\":true,"
#endif
    "\"pcf\":{\"address\":%u,\"bits\":8,\"inputChannel\":%u,\"loopbackChannel\":%s,\"referenceMv\":%u,\"sampleRateHz\":%u,\"channelSelection\":true},"
    "\"ppg\":{\"address\":%u,\"bits\":18,\"sampleRateHz\":%u,\"countsPerDacCode\":%u,\"baselineSamples\":%u}}",
    PCF_ADDRESS, PCF_INPUT_CHANNEL, loopback, PCF_REFERENCE_MV, ANALOG_SAMPLE_RATE_HZ,
    MAX_ADDRESS, PPG_SAMPLE_RATE_HZ, PPG_COUNTS_PER_DAC_CODE, PPG_BASELINE_SAMPLES);
  return String(value);
}

#if ESP_ARDUINO_VERSION_MAJOR >= 4
void startAdvertising() {
  lastAdvertisingAttempt = millis();
  const BTStatus started = advertising.start();
  if (!started) {
    restartAdvertising.store(true);
    if (SERIAL_DIAGNOSTICS) Serial.printf("BLE advertising failed: %s\n", started.toString());
    return;
  }
  if (SERIAL_DIAGNOSTICS) Serial.printf("Advertising %s, service %s\n", DEVICE_NAME, SERVICE_UUID);
}

void startBluetooth() {
  const BTStatus initialized = BLE.begin(DEVICE_NAME);
  if (!initialized) {
    if (SERIAL_DIAGNOSTICS) Serial.printf("BLE initialization failed: %s\n", initialized.toString());
    return;
  }

  BLEServer server = BLE.createServer();
  if (!server) {
    if (SERIAL_DIAGNOSTICS) Serial.println("BLE server creation failed.");
    return;
  }
  server.onConnect([](BLEServer &, const BLEConnInfo &) { onBleConnected(); });
  server.onDisconnect([](BLEServer &, const BLEConnInfo &, uint8_t) { onBleDisconnected(); });
  // Restart from the Arduino loop so the BLE host can finish the disconnect.
  server.advertiseOnDisconnect(false);

  const BLEUUID serviceUuid(SERVICE_UUID);
  BLEService service = server.createService(serviceUuid);
  if (!service) {
    if (SERIAL_DIAGNOSTICS) Serial.println("BioScope BLE service creation failed.");
    return;
  }
  dataCharacteristic = service.createCharacteristic(BLEUUID(DATA_UUID), BLEProperty::Notify, BLEPermission::None);
  BLECharacteristic metadata = service.createCharacteristic(BLEUUID(METADATA_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  BLECharacteristic control = service.createCharacteristic(BLEUUID(CONTROL_UUID), BLEProperty::Write, BLEPermission::WriteOpen);
  statusCharacteristic = service.createCharacteristic(BLEUUID(STATUS_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  inputStatusCharacteristic = service.createCharacteristic(BLEUUID(INPUT_STATUS_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  if (!dataCharacteristic || !metadata || !control || !statusCharacteristic || !inputStatusCharacteristic) {
    if (SERIAL_DIAGNOSTICS) Serial.println("BioScope BLE characteristic creation failed.");
    return;
  }
  dataCharacteristic.onSubscribe([](BLECharacteristic &, const BLEConnInfo &, uint16_t subscription) {
    subscribed.store((subscription & static_cast<uint16_t>(BLESubscription::Notify)) != 0);
  });
  control.onWrite([](BLECharacteristic &characteristic, const BLEConnInfo &connection) {
    size_t length = 0;
    const uint8_t *value = characteristic.getValue(&length);
    if (length != 1) return;
    if (value[0] == DISCONNECT_COMMAND) {
      const BTStatus result = characteristic.getService().getServer().disconnect(connection.getHandle());
      if (SERIAL_DIAGNOSTICS && !result) Serial.printf("BLE disconnect failed: %s\n", result.toString());
    } else {
      requestControl(value[0]);
    }
  });
  metadata.setValue(firmwareMetadata());
  publishStatus();

  const BTStatus started = server.start();
  if (!started) {
    if (SERIAL_DIAGNOSTICS) Serial.printf("BLE GATT server start failed: %s\n", started.toString());
    return;
  }

  BLEAdvertisementData advertisement;
  advertisement.setFlags(BLEAdvFlag::GeneralDisc | BLEAdvFlag::BrEdrNotSupported);
  advertisement.addServiceUUID(serviceUuid);
  BLEAdvertisementData response;
  response.setName(DEVICE_NAME);
  advertising = BLE.getAdvertising();
  advertising.setScanResponse(true);
  advertising.setAdvertisementData(advertisement);
  advertising.setScanResponseData(response);
  startAdvertising();
}
#else
void startBluetooth() {
  BLEDevice::init(DEVICE_NAME);
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  BLEService *service = server->createService(SERVICE_UUID);
  dataCharacteristic = service->createCharacteristic(DATA_UUID, BLECharacteristic::PROPERTY_NOTIFY);
#if defined(CONFIG_NIMBLE_ENABLED)
  dataCharacteristic->setCallbacks(new SubscriptionCallbacks());
#else
  BLE2902 *subscription = new BLE2902();
  subscription->setCallbacks(new SubscriptionCallbacks());
  dataCharacteristic->addDescriptor(subscription);
#endif
  service->createCharacteristic(METADATA_UUID, BLECharacteristic::PROPERTY_READ)->setValue(firmwareMetadata());
  service->createCharacteristic(CONTROL_UUID, BLECharacteristic::PROPERTY_WRITE)->setCallbacks(new ControlCallbacks());
  statusCharacteristic = service->createCharacteristic(STATUS_UUID, BLECharacteristic::PROPERTY_READ);
  inputStatusCharacteristic = service->createCharacteristic(INPUT_STATUS_UUID, BLECharacteristic::PROPERTY_READ);
  publishStatus();
  service->start();

  BLEAdvertisementData advertisement;
  advertisement.setFlags(0x06);
  advertisement.setCompleteServices(BLEUUID(SERVICE_UUID));
  BLEAdvertisementData response;
  response.setName(DEVICE_NAME);
  BLEAdvertising *advertising = BLEDevice::getAdvertising();
  advertising->setAdvertisementData(advertisement);
  advertising->setScanResponseData(response);
  BLEDevice::startAdvertising();
  if (SERIAL_DIAGNOSTICS) Serial.printf("Advertising %s, service %s\n", DEVICE_NAME, SERVICE_UUID);
}
#endif

void printDiagnostics() {
  Serial.printf("BLE=%s notifications=%s mode=%u PCF8591=%s MAX30102=%s ",
    connected.load() ? "connected" : "disconnected", subscribed.load() ? "subscribed" : "off",
    mode, healthLabel(pcf), healthLabel(maxSensor));
  if (!haveSample) Serial.print("waiting for sample ");
  else {
    if (mode == Analog) Serial.printf("AIN%u ADC=%u ", inputChannel, lastAdc);
    else Serial.printf("RED=%lu IR=%lu optical counts ", static_cast<unsigned long>(lastRed), static_cast<unsigned long>(lastIr));
    if (mode != Ppg) {
      if (lastDac.flags & DAC_VALID) Serial.printf("DAC-written=%u ", lastDac.code);
      else Serial.print("DAC-write unavailable ");
      if (lastDac.flags & LOOPBACK_VALID) Serial.printf("AOUT readback ADC=%u ", lastDac.readback);
    }
  }
  Serial.printf("samples=%lu notifyCalls=%lu skippedSlots=%lu\n",
    static_cast<unsigned long>(acquired), static_cast<unsigned long>(notifyCalls), static_cast<unsigned long>(lostSlots));
}
} // namespace BioScope

void setup() {
  using namespace BioScope;
  Serial.begin(115200);
  // Give native USB CDC a moment to enumerate, while still starting headless.
  delay(800);
  if (SERIAL_DIAGNOSTICS) {
    Serial.println("\nBioScope ESP32-C3 / PCF8591 and MAX30102");
    Serial.printf("Arduino-ESP32 %s, firmware built %s %s\n", ESP_ARDUINO_VERSION_STR, __DATE__, __TIME__);
  }
  // Start GATT and advertising before probing a potentially faulty I2C bus.
  startBluetooth();
  i2cReady = sensorBus.begin(SDA_PIN, SCL_PIN, I2C_CLOCK_HZ);
  if (i2cReady) {
    if (SERIAL_DIAGNOSTICS) {
      sensorBus.setTimeOut(10);
      scanBus();
      sensorBus.setTimeOut(50);
    }
    pcf = initializePcf();
    maxSensor = initializeOptical();
  } else {
    if (SERIAL_DIAGNOSTICS) Serial.println("I2C initialization failed. Check GPIO assignments.");
    pcf = maxSensor = InitFailed;
  }
  if (SERIAL_DIAGNOSTICS) {
    Serial.printf("PCF8591 0x%02X: %s; AIN%u, reference %u mV, AOUT loopback %s\n",
      PCF_ADDRESS, healthLabel(pcf), PCF_INPUT_CHANNEL, PCF_REFERENCE_MV, ENABLE_DAC_LOOPBACK ? "enabled" : "disabled");
    Serial.printf("MAX30102 at 0x%02X: %s; red/IR, %u FIFO records/s\n", MAX_ADDRESS, healthLabel(maxSensor), PPG_SAMPLE_RATE_HZ);
    Serial.println("When BLE is disconnected: 1=PCF8591, 2=PPG, 3=PPG to DAC, a-d=AIN0-AIN3, s=scan inputs.");
  }
  lastSensorRetryAt = millis();
  setMode(STARTUP_MODE);
}

void loop() {
  using namespace BioScope;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  if (!connected.load() && millis() - lastAdvertisingAttempt >= ADVERTISING_RETRY_MS && restartAdvertising.exchange(false)) {
    startAdvertising();
  }
#else
  if (restartAdvertising.exchange(false) && !connected.load()) BLEDevice::startAdvertising();
#endif
  const uint8_t requested = requestedControl.exchange(0);
  if (connected.load()) {
    if (scanningInputs) setMode(mode);
    if (requested >= INPUT_COMMAND_BASE) setAnalogInput(requested - INPUT_COMMAND_BASE);
    else if (requested && requested != mode) setMode(static_cast<Mode>(requested));
  }
  while (Serial.available()) {
    const int command = Serial.read();
    if (connected.load()) continue;
    if (command >= '1' && command <= '3') setMode(static_cast<Mode>(command - '0'));
    else if (command >= 'a' && command <= 'd') setAnalogInput(command - 'a');
    else if (command == 's') scanningInputs = true;
  }
  if (!subscribed.load()) batchCount = 0;
  retrySensorInitialization();
  if (scanningInputs) scanAnalogInputs();
  else if (mode == Analog) sampleAnalog();
  sampleOptical();
  publishStatus();
  const uint32_t now = millis();
  if (SERIAL_DIAGNOSTICS && !scanningInputs && now - lastDiagnosticAt >= 1000) {
    lastDiagnosticAt = now;
    printDiagnostics();
  }
  vTaskDelay(1);
}
