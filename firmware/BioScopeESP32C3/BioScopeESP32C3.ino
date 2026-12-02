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
constexpr bool ENABLE_DAC_LOOPBACK = false; // Set true only after wiring AOUT -> AIN2.
constexpr uint8_t LOOPBACK_CHANNEL = 2;
constexpr bool SERIAL_DIAGNOSTICS = true;

namespace BioScope {
constexpr char DEVICE_NAME[] = "BioScope-ESP32-C3";
constexpr char SERVICE_UUID[] = "9d2f0001-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char DATA_UUID[] = "9d2f0002-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char METADATA_UUID[] = "9d2f0003-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char CONTROL_UUID[] = "9d2f0004-7d9a-4b6f-8c20-1a5d3e700001";
constexpr char STATUS_UUID[] = "9d2f0005-7d9a-4b6f-8c20-1a5d3e700001";
constexpr uint32_t I2C_CLOCK_HZ = 100000; // PCF8591 uses standard-mode I2C.
constexpr uint8_t MAX_ADDRESS = 0x57;
constexpr uint8_t MAX_FIFO_POINTERS = 0x04;
constexpr uint8_t MAX_FIFO_DATA = 0x07;
constexpr uint8_t MAX_MODE_CONFIG = 0x09;
constexpr uint8_t MAX_PART_ID = 0xff;
constexpr uint8_t PCF_DAC_ENABLE = 0x40;
constexpr uint16_t ANALOG_SAMPLE_RATE_HZ = 100;
constexpr uint16_t PPG_SENSOR_RATE_HZ = 100;
constexpr uint8_t PPG_FIFO_AVERAGE = 2;
constexpr uint16_t PPG_SAMPLE_RATE_HZ = PPG_SENSOR_RATE_HZ / PPG_FIFO_AVERAGE;
constexpr uint32_t ANALOG_INTERVAL_US = 1000000UL / ANALOG_SAMPLE_RATE_HZ;
constexpr uint32_t PPG_POLL_INTERVAL_US = 5000;
constexpr uint8_t PPG_LED_CURRENT = 0x24;
constexpr uint16_t PPG_BASELINE_SAMPLES = 64;
constexpr uint16_t PPG_COUNTS_PER_DAC_CODE = 16;
constexpr uint8_t DAC_VALID = 1;
constexpr uint8_t LOOPBACK_VALID = 2;
constexpr uint8_t ANALOG_BATCH_SIZE = 4;
constexpr uint8_t PPG_BATCH_SIZE = 2;

static_assert(SDA_PIN != SCL_PIN, "SDA and SCL must be separate GPIOs");
static_assert(PCF_ADDRESS >= 0x48 && PCF_ADDRESS <= 0x4f, "Check the PCF8591 address straps");
static_assert(PCF_INPUT_CHANNEL <= 3 && LOOPBACK_CHANNEL <= 3, "PCF8591 channels are AIN0 through AIN3");
static_assert(!ENABLE_DAC_LOOPBACK || PCF_INPUT_CHANNEL != LOOPBACK_CHANNEL, "Use a dedicated loopback input");
static_assert(PCF_REFERENCE_MV > 0 && PCF_REFERENCE_MV <= 6000, "Check PCF8591 reference voltage");

enum Mode : uint8_t { Analog = 1, Ppg = 2, PpgDac = 3 };
enum SensorHealth : uint8_t { Missing = 0, InitFailed = 1, Ready = 2, TransferFailed = 3 };

MAX30105 optical;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
BLECharacteristic dataCharacteristic;
BLECharacteristic statusCharacteristic;
#else
BLECharacteristic *dataCharacteristic = nullptr;
BLECharacteristic *statusCharacteristic = nullptr;
std::atomic<bool> restartAdvertising{false};
#endif
std::atomic<bool> connected{false};
std::atomic<bool> subscribed{false};
std::atomic<uint8_t> requestedMode{0};
uint32_t lastPublishedStatus = UINT32_MAX;
Mode mode = Analog;
uint8_t epoch = 0;
SensorHealth pcf = Missing;
SensorHealth maxSensor = Missing;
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
bool ppgFifoNeedsReset = false;

struct DacResult {
  uint8_t code = 0;
  uint8_t readback = 0;
  uint8_t flags = 0;
};
DacResult lastDac;

void publishStatus() {
  const uint32_t status = uint32_t(mode) | uint32_t(epoch) << 8 | uint32_t(pcf) << 16 | uint32_t(maxSensor) << 24;
  if (!statusCharacteristic || status == lastPublishedStatus) return;
  const uint8_t value[] = {uint8_t(mode), epoch, uint8_t(pcf), uint8_t(maxSensor)};
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  statusCharacteristic.setValue(value, sizeof(value));
#else
  statusCharacteristic->setValue(value, sizeof(value));
#endif
  lastPublishedStatus = status;
}

void onBleConnected() {
  subscribed.store(false);
  connected.store(true);
}

void onBleDisconnected() {
  subscribed.store(false);
  requestedMode.store(0);
  connected.store(false);
}

void requestMode(uint8_t command) {
  if (command >= Analog && command <= PpgDac) requestedMode.store(command);
}

#if ESP_ARDUINO_VERSION_MAJOR < 4
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override {
    onBleConnected();
  }
  void onDisconnect(BLEServer *) override {
    onBleDisconnected();
    restartAdvertising.store(true);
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
    if (characteristic->getLength() == 1) requestMode(characteristic->getData()[0]);
  }
};
#endif

bool responds(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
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
  Wire.beginTransmission(PCF_ADDRESS);
  Wire.write(channel | (dacEnabled ? PCF_DAC_ENABLE : 0));
  return Wire.endTransmission() == 0;
}

bool readPcf(uint8_t channel, bool dacEnabled, uint8_t &code) {
  if (!selectPcfChannel(channel, dacEnabled) || Wire.requestFrom(PCF_ADDRESS, size_t(2)) != 2) return false;
  Wire.read(); // PCF8591 returns the preceding conversion first.
  code = static_cast<uint8_t>(Wire.read());
  return true;
}

bool writePcfDac(uint8_t code) {
  Wire.beginTransmission(PCF_ADDRESS);
  Wire.write(PCF_DAC_ENABLE | PCF_INPUT_CHANNEL);
  Wire.write(code);
  return Wire.endTransmission() == 0;
}

bool readOpticalRegisters(uint8_t reg, uint8_t *bytes, size_t count) {
  Wire.beginTransmission(MAX_ADDRESS);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(MAX_ADDRESS, count) != count) return false;
  for (size_t index = 0; index < count; ++index) bytes[index] = static_cast<uint8_t>(Wire.read());
  return true;
}

bool clearOpticalFifo() {
  Wire.beginTransmission(MAX_ADDRESS);
  Wire.write(MAX_FIFO_POINTERS);
  Wire.write(uint8_t(0)); // Write pointer, overflow counter, and read pointer.
  Wire.write(uint8_t(0));
  Wire.write(uint8_t(0));
  return Wire.endTransmission() == 0;
}

SensorHealth initializePcf() {
  if (!responds(PCF_ADDRESS)) return Missing;
  uint8_t testCode;
  return readPcf(PCF_INPUT_CHANNEL, false, testCode) ? Ready : InitFailed;
}

SensorHealth initializeOptical() {
  if (!responds(MAX_ADDRESS)) return Missing;
  uint8_t partId = 0;
  if (!readOpticalRegisters(MAX_PART_ID, &partId, 1)) return InitFailed;
  Serial.printf("MAX3010x PART_ID=0x%02X (MAX30102 expects 0x15; shared with some family members)\n", partId);
  if (partId != 0x15 || !optical.begin(Wire, I2C_CLOCK_HZ, MAX_ADDRESS)) return InitFailed;
  optical.setup(PPG_LED_CURRENT, PPG_FIFO_AVERAGE, 2, PPG_SENSOR_RATE_HZ, 411, 4096);
  optical.disableFIFORollover();
  uint8_t configuration[3];
  // Check FIFO average=2, red+IR mode, 4096 nA range, 100 Hz and 411 us pulse width.
  if (!readOpticalRegisters(0x08, configuration, sizeof(configuration)) ||
      (configuration[0] & 0xf0) != 0x20 || (configuration[1] & 0xc7) != 0x03 ||
      (configuration[2] & 0x7f) != 0x27) return InitFailed;
  optical.shutDown();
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

void setMode(Mode next) {
  mode = next;
  epoch = (epoch + 1) & 0x3f;
  sequence = 0;
  batchCount = 0;
  haveSample = false;
  haveBaseline = false;
  ppgFifoNeedsReset = false;
  if (initialized(maxSensor)) {
    optical.shutDown();
    const bool cleared = clearOpticalFifo();
    if (mode != Analog) optical.wakeUp();
    uint8_t config = 0;
    const uint8_t expectedMode = mode == Analog ? 0x83 : 0x03;
    maxSensor = cleared && readOpticalRegisters(MAX_MODE_CONFIG, &config, 1) &&
      (config & 0xc7) == expectedMode ? Ready : TransferFailed;
    ppgFifoNeedsReset = !cleared;
  }
  if (initialized(pcf) && mode == Ppg && !selectPcfChannel(PCF_INPUT_CHANNEL, false)) pcf = TransferFailed;
  nextAnalogAt = micros() + ANALOG_INTERVAL_US;
  publishStatus();
  Serial.printf("Acquisition mode %u, epoch %u\n", mode, epoch);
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
    delayMicroseconds(100); // Settle before converting the physical AOUT on AIN2.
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
  if (!readPcf(PCF_INPUT_CHANNEL, true, lastAdc)) {
    pcf = TransferFailed;
    skipSlots(1);
    return;
  }
  lastDac = driveDac(lastAdc);
  const uint8_t record[] = {lastAdc, lastDac.code, lastDac.readback, lastDac.flags};
  appendSample(record, sizeof(record), ANALOG_BATCH_SIZE);
}

uint8_t opticalDacCode(uint32_t ir) {
  if (!haveBaseline) {
    irBaseline = ir;
    haveBaseline = true;
  }
  irBaseline += (ir - irBaseline) / PPG_BASELINE_SAMPLES;
  const long code = 128 + lroundf((ir - irBaseline) / PPG_COUNTS_PER_DAC_CODE);
  return static_cast<uint8_t>(constrain(code, 0L, 255L));
}

uint32_t fifoOpticalCount(const uint8_t *bytes) {
  return uint32_t(bytes[0] & 3) << 16 | uint32_t(bytes[1]) << 8 | bytes[2];
}

void appendPpgSample(const uint8_t *bytes) {
  lastRed = fifoOpticalCount(bytes);
  lastIr = fifoOpticalCount(bytes + 3);
  lastDac = mode == PpgDac ? driveDac(opticalDacCode(lastIr)) : DacResult{};
  // Red and IR are 18-bit counts in little-endian 24-bit words.
  // In PPG-to-DAC mode red's spare bits 18 and 19 carry DAC validity flags.
  const uint8_t record[] = {
    uint8_t(lastRed), uint8_t(lastRed >> 8), uint8_t((lastRed >> 16) | (lastDac.flags << 2)),
    uint8_t(lastIr), uint8_t(lastIr >> 8), uint8_t(lastIr >> 16),
    lastDac.code, lastDac.readback
  };
  appendSample(record, mode == PpgDac ? 8 : 6, PPG_BATCH_SIZE);
}

void sampleOptical() {
  if (!initialized(maxSensor)) return;
  const uint32_t now = micros();
  if (now - lastPpgPoll < PPG_POLL_INTERVAL_US) return;
  lastPpgPoll = now;

  uint8_t pointers[3];
  if (!readOpticalRegisters(MAX_FIFO_POINTERS, pointers, sizeof(pointers))) {
    maxSensor = TransferFailed;
    return;
  }
  const uint8_t pending = (pointers[0] - pointers[2]) & 0x1f;
  const uint8_t overflow = pointers[1] & 0x1f;
  if (overflow || ppgFifoNeedsReset) {
    // With rollover disabled, a nonzero overflow implies a full 32-entry
    // FIFO. The hardware counter saturates at 31, so the gap is a lower bound.
    if (!clearOpticalFifo()) {
      maxSensor = TransferFailed;
      return;
    }
    skipSlots(overflow ? 32 + overflow : pending);
    ppgFifoNeedsReset = false;
    haveBaseline = false;
    maxSensor = Ready;
    return;
  }
  if (!pending) return;
  const uint8_t count = min(pending, uint8_t(8));
  uint8_t fifo[8 * 6];
  // SparkFun configures the part. Read complete FIFO records with Wire's
  // checked byte count so a short bus read can never look like optical data.
  if (!readOpticalRegisters(MAX_FIFO_DATA, fifo, count * 6)) {
    skipSlots(1); // A short FIFO transaction makes the next position uncertain.
    ppgFifoNeedsReset = true;
    maxSensor = TransferFailed;
    return;
  }
  maxSensor = Ready;
  for (uint8_t index = 0; index < count; ++index) appendPpgSample(fifo + index * 6);
}

String firmwareMetadata() {
  char value[300];
  char loopback[5] = "null";
  if (ENABLE_DAC_LOOPBACK) snprintf(loopback, sizeof(loopback), "%u", LOOPBACK_CHANNEL);
  snprintf(value, sizeof(value),
    "{\"version\":2,\"board\":\"esp32-c3\","
    "\"pcf\":{\"address\":%u,\"bits\":8,\"inputChannel\":%u,\"loopbackChannel\":%s,\"referenceMv\":%u,\"sampleRateHz\":%u},"
    "\"ppg\":{\"address\":%u,\"bits\":18,\"sampleRateHz\":%u,\"countsPerDacCode\":%u,\"baselineSamples\":%u}}",
    PCF_ADDRESS, PCF_INPUT_CHANNEL, loopback, PCF_REFERENCE_MV, ANALOG_SAMPLE_RATE_HZ,
    MAX_ADDRESS, PPG_SAMPLE_RATE_HZ, PPG_COUNTS_PER_DAC_CODE, PPG_BASELINE_SAMPLES);
  return String(value);
}

#if ESP_ARDUINO_VERSION_MAJOR >= 4
void startBluetooth() {
  const BTStatus initialized = BLE.begin(DEVICE_NAME);
  if (!initialized) {
    Serial.printf("BLE initialization failed: %s\n", initialized.toString());
    return;
  }

  BLEServer server = BLE.createServer();
  if (!server) {
    Serial.println("BLE server creation failed.");
    return;
  }
  server.onConnect([](BLEServer &, const BLEConnInfo &) { onBleConnected(); });
  server.onDisconnect([](BLEServer &, const BLEConnInfo &, uint8_t) { onBleDisconnected(); });
  server.advertiseOnDisconnect(true);

  const BLEUUID serviceUuid(SERVICE_UUID);
  BLEService service = server.createService(serviceUuid);
  if (!service) {
    Serial.println("BioScope BLE service creation failed.");
    return;
  }
  dataCharacteristic = service.createCharacteristic(BLEUUID(DATA_UUID), BLEProperty::Notify, BLEPermission::None);
  BLECharacteristic metadata = service.createCharacteristic(BLEUUID(METADATA_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  BLECharacteristic control = service.createCharacteristic(BLEUUID(CONTROL_UUID), BLEProperty::Write, BLEPermission::WriteOpen);
  statusCharacteristic = service.createCharacteristic(BLEUUID(STATUS_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  if (!dataCharacteristic || !metadata || !control || !statusCharacteristic) {
    Serial.println("BioScope BLE characteristic creation failed.");
    return;
  }
  dataCharacteristic.onSubscribe([](BLECharacteristic &, const BLEConnInfo &, uint16_t subscription) {
    subscribed.store((subscription & static_cast<uint16_t>(BLESubscription::Notify)) != 0);
  });
  control.onWrite([](BLECharacteristic &characteristic, const BLEConnInfo &) {
    size_t length = 0;
    const uint8_t *value = characteristic.getValue(&length);
    if (length == 1) requestMode(value[0]);
  });
  metadata.setValue(firmwareMetadata());
  publishStatus();

  const BTStatus started = server.start();
  if (!started) {
    Serial.printf("BLE GATT server start failed: %s\n", started.toString());
    return;
  }

  BLEAdvertisementData advertisement;
  advertisement.setFlags(BLEAdvFlag::GeneralDisc | BLEAdvFlag::BrEdrNotSupported);
  advertisement.addServiceUUID(serviceUuid);
  BLEAdvertisementData response;
  response.setName(DEVICE_NAME);
  BLEAdvertising advertising = BLE.getAdvertising();
  advertising.setScanResponse(true);
  advertising.setAdvertisementData(advertisement);
  advertising.setScanResponseData(response);
  const BTStatus advertisingStarted = advertising.start();
  if (!advertisingStarted) {
    Serial.printf("BLE advertising failed: %s\n", advertisingStarted.toString());
    return;
  }
  Serial.printf("Advertising %s, service %s\n", DEVICE_NAME, SERVICE_UUID);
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
  Serial.printf("Advertising %s, service %s\n", DEVICE_NAME, SERVICE_UUID);
}
#endif

void printDiagnostics() {
  Serial.printf("BLE=%s notifications=%s mode=%u PCF8591=%s MAX30102=%s ",
    connected.load() ? "connected" : "disconnected", subscribed.load() ? "subscribed" : "off",
    mode, healthLabel(pcf), healthLabel(maxSensor));
  if (!haveSample) Serial.print("waiting for sample ");
  else {
    if (mode == Analog) Serial.printf("AIN%u ADC=%u ", PCF_INPUT_CHANNEL, lastAdc);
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
  Serial.println("\nBioScope ESP32-C3 / PCF8591 and MAX30102");
  Serial.printf("Arduino-ESP32 %s, firmware built %s %s\n", ESP_ARDUINO_VERSION_STR, __DATE__, __TIME__);
  // Start GATT and advertising before probing a potentially faulty I2C bus.
  startBluetooth();
  if (Wire.begin(SDA_PIN, SCL_PIN, I2C_CLOCK_HZ)) {
    Wire.setTimeOut(10);
    scanBus();
    pcf = initializePcf();
    maxSensor = initializeOptical();
  } else {
    Serial.println("I2C initialization failed. Check GPIO assignments.");
    pcf = maxSensor = InitFailed;
  }
  Serial.printf("PCF8591 0x%02X: %s; AIN%u, reference %u mV, AOUT loopback %s\n",
    PCF_ADDRESS, healthLabel(pcf), PCF_INPUT_CHANNEL, PCF_REFERENCE_MV, ENABLE_DAC_LOOPBACK ? "enabled" : "disabled");
  Serial.printf("MAX30102 at 0x%02X: %s; red/IR, %u FIFO records/s\n", MAX_ADDRESS, healthLabel(maxSensor), PPG_SAMPLE_RATE_HZ);
  Serial.println("Commands when BLE is disconnected: 1=PCF8591, 2=PPG, 3=PPG to DAC.");
  setMode(Analog);
  nextAnalogAt = micros() + ANALOG_INTERVAL_US;
}

void loop() {
  using namespace BioScope;
#if ESP_ARDUINO_VERSION_MAJOR < 4
  if (restartAdvertising.exchange(false) && !connected.load()) BLEDevice::startAdvertising();
#endif
  const uint8_t requested = requestedMode.exchange(0);
  if (connected.load() && requested && requested != mode) setMode(static_cast<Mode>(requested));
  while (Serial.available()) {
    const int command = Serial.read();
    if (!connected.load() && command >= '1' && command <= '3') setMode(static_cast<Mode>(command - '0'));
  }
  if (!subscribed.load()) batchCount = 0;
  if (mode == Analog) sampleAnalog();
  else sampleOptical();
  publishStatus();
  const uint32_t now = millis();
  if (SERIAL_DIAGNOSTICS && now - lastDiagnosticAt >= 1000) {
    lastDiagnosticAt = now;
    printDiagnostics();
  }
  vTaskDelay(1);
}
