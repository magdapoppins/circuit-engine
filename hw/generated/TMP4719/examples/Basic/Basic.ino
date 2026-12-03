#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;
bool ready = false;

void printMeasurement(const char *name, bool ok, float value) {
    Serial.print(name);
    Serial.print(": ");
    if (ok) {
        Serial.print(value, 4);
        Serial.println(" C");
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
    const unsigned long start = millis();

    if (!ready) {
        ready = sensor.begin();
    }

    if (ready) {
        float value = 0.0f;
        bool ok = sensor.read_temperature(value);
        printMeasurement("temperature", ok, value);

        ok = sensor.read_temperature_2(value);
        printMeasurement("temperature_2", ok, value);

        ok = sensor.read_temperature_3(value);
        printMeasurement("temperature_3", ok, value);
    } else {
        Serial.println("DEVICE_X not found");
    }

    const unsigned long elapsed = millis() - start;
    if (elapsed < 1000) {
        delay(1000 - elapsed);
    }
}
