#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;
bool ready = false;

// DEVICE_X has no documented registers. Address 0x00 is only a placeholder to
// demonstrate readRegister(); replace it with a register you need.
const uint8_t EXAMPLE_REGISTER = 0x00;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    ready = device.begin();
    if (!ready) {
        Serial.println("DEVICE_X not found");
    }
}

void loop() {
    if (!ready) {
        ready = device.begin();
    }

    uint16_t value = 0;
    if (ready && device.readRegister(EXAMPLE_REGISTER, value)) {
        Serial.print("Register 0x");
        Serial.print(EXAMPLE_REGISTER, HEX);
        Serial.print(": 0x");
        Serial.println(value, HEX);
    } else {
        Serial.println("DEVICE_X read failed");
    }

    delay(1000);
}
