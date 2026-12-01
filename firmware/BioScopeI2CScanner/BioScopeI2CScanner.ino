#include <Arduino.h>
#include <Wire.h>

#if !CONFIG_IDF_TARGET_ESP32C3
#error "Select an ESP32-C3 board, such as ESP32C3 Dev Module."
#endif

// Use the same verified GPIO labels as BioScopeESP32C3.ino.
constexpr int SDA_PIN = 4;
constexpr int SCL_PIN = 5;
constexpr uint32_t I2C_CLOCK_HZ = 100000;
bool busReady = false;

void setup() {
  Serial.begin(115200);
  delay(800);
  busReady = Wire.begin(SDA_PIN, SCL_PIN, I2C_CLOCK_HZ);
  Wire.setTimeOut(10);
}

void loop() {
  if (!busReady) {
    Serial.println("I2C initialization failed. Verify the configured SDA/SCL GPIO numbers.");
    delay(3000);
    return;
  }
  Serial.printf("\nI2C scan at 100 kHz: SDA=GPIO%d SCL=GPIO%d\n", SDA_PIN, SCL_PIN);
  unsigned found = 0;
  unsigned busErrors = 0;
  for (uint8_t address = 0x08; address <= 0x77; ++address) {
    Wire.beginTransmission(address);
    const uint8_t result = Wire.endTransmission();
    if (result == 0) {
      ++found;
      const char *label = address == 0x57 ? " (MAX3010x address)" :
        address >= 0x48 && address <= 0x4f ? " (possible PCF8591 address)" : "";
      Serial.printf("  Found 0x%02X%s\n", address, label);
    } else if (result != 2 && result != 3) {
      ++busErrors;
    }
  }
  Serial.printf("%u responding device(s), %u bus errors. Expected 0x48 and 0x57 with default wiring.\n", found, busErrors);
  delay(3000);
}
