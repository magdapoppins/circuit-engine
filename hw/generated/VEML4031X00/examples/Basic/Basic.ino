#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;
bool ready = false;

// Reads two 8-bit registers (low byte first) and joins them into a 16-bit word.
bool readWord(uint8_t lowRegister, uint16_t &word) {
    uint16_t low = 0;
    uint16_t high = 0;
    if (!sensor.readRegister(lowRegister, low)) {
        return false;
    }
    if (!sensor.readRegister(static_cast<uint8_t>(lowRegister + 1), high)) {
        return false;
    }
    word = static_cast<uint16_t>((high << 8) | low);
    return true;
}

void printWord(const char *label, uint8_t lowRegister) {
    uint16_t word = 0;
    Serial.print(label);
    if (readWord(lowRegister, word)) {
        Serial.println(word);
    } else {
        Serial.println("read failed");
    }
}

void setup() {
    Serial.begin(115200);
    Wire.begin();
    ready = sensor.begin();
    if (!ready) {
        Serial.println("DEVICE_X not found");
    }
}

void loop() {
    if (!ready) {
        ready = sensor.begin();
    }
    if (ready) {
        printWord("ALS raw: ", 0x10);
        printWord("IR raw: ", 0x12);
    } else {
        Serial.println("DEVICE_X not ready");
    }
    delay(1000);
}
