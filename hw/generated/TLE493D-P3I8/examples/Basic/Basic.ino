#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

// The DEVICE_X spec lists no I2C address. Replace this placeholder.
const uint8_t DEVICE_X_ADDRESS = 0x00;

DeviceX device;
bool ready = false;

// The spec defines no measurements, so this prints raw register values.
void printRegister(const char *name, uint8_t reg) {
    uint16_t value = 0;
    Serial.print(name);
    Serial.print(": ");
    if (device.readRegister(reg, value)) {
        Serial.print("0x");
        Serial.println(value, HEX);
    } else {
        Serial.println("read failed");
    }
}

void setup() {
    Serial.begin(115200);
    Wire.begin();
    ready = device.begin(Wire, DEVICE_X_ADDRESS);
}

void loop() {
    if (!ready) {
        Serial.println("DEVICE_X not found");
        ready = device.begin(Wire, DEVICE_X_ADDRESS);
    } else {
        printRegister("bx_msb", 0x00);
        printRegister("bx_lsb", 0x01);
        printRegister("by_msb", 0x02);
        printRegister("by_lsb", 0x03);
        printRegister("bz_msb", 0x04);
        printRegister("bz_lsb", 0x05);
        printRegister("temp_msb", 0x06);
        printRegister("temp_lsb", 0x07);
        printRegister("diag", 0x09);
        Serial.println();
    }
    delay(1000);
}
