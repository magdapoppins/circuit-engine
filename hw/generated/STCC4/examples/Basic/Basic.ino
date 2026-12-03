#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;
bool ready = false;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    ready = sensor.begin();
    if (!ready) {
        Serial.println("DEVICE_X not found");
    }
}

void loop() {
    static uint32_t last = 0;

    if (!ready) {
        delay(1000);
        ready = sensor.begin();
        return;
    }

    // Three single-shot measurements take about 1.5 s, so when that exceeds
    // the 1 s interval the next round starts immediately.
    uint32_t now = millis();
    if (now - last < 1000) {
        delay(1000 - (now - last));
    }
    last = millis();

    float value;

    if (sensor.read_co2_concentration(value)) {
        Serial.print("CO2: ");
        Serial.print(value, 0);
        Serial.println(" ppm");
    } else {
        Serial.println("CO2: read failed");
    }

    if (sensor.read_temperature(value)) {
        Serial.print("Temperature: ");
        Serial.print(value, 2);
        Serial.println(" C");
    } else {
        Serial.println("Temperature: read failed");
    }

    if (sensor.read_relative_humidity(value)) {
        Serial.print("Relative humidity: ");
        Serial.print(value, 2);
        Serial.println(" %RH");
    } else {
        Serial.println("Relative humidity: read failed");
    }
}

