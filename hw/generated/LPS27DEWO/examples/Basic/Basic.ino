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
  const unsigned long start = millis();

  if (!ready) {
    ready = sensor.begin();
    if (!ready) {
      Serial.println("DEVICE_X not found");
    }
  }

  if (ready) {
    float pressure = 0.0f;
    if (sensor.read_pressure(pressure)) {
      Serial.print("Pressure: ");
      Serial.print(pressure, 2);
      Serial.println(" hPa");
    } else {
      Serial.println("Pressure read failed");
    }

    float temperature = 0.0f;
    if (sensor.read_temperature(temperature)) {
      Serial.print("Temperature: ");
      Serial.print(temperature, 2);
      Serial.println(" °C");
    } else {
      Serial.println("Temperature read failed");
    }
  }

  // The two reads take about 2 s together, so successful cycles run back to back.
  // Shorter cycles (for example, device missing) are paced to once a second.
  const unsigned long elapsed = millis() - start;
  if (elapsed < 1000) {
    delay(1000 - elapsed);
  }
}

