#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;
bool ready = false;

// DEVICE_X has no documented measurements or registers. Register 0x00 is only
// a placeholder to show how readRegister() is used.
const uint8_t EXAMPLE_REGISTER = 0x00;

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);

  ready = device.begin();  // Wire, address 0x6B
  if (!ready) {
    Serial.println("DEVICE_X not found");
  }
}

void loop() {
  if (!ready) {
    ready = device.begin();
    if (!ready) {
      Serial.println("DEVICE_X not found");
      delay(1000);
      return;
    }
  }

  uint16_t value = 0;
  if (device.readRegister(EXAMPLE_REGISTER, value)) {
    Serial.print("Register 0x");
    Serial.print(EXAMPLE_REGISTER, HEX);
    Serial.print(" = 0x");
    Serial.println(value, HEX);
  } else {
    Serial.println("Read failed");
  }

  delay(1000);
}
