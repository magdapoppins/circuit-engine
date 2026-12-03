#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

class DeviceX {
public:
    DeviceX();

    // Call wire.begin() before this. Returns false if the device does not
    // acknowledge its address.
    bool begin(TwoWire &wire = Wire, uint8_t address = 0x64);

    // Each call performs one single-shot measurement (blocks about 0.5 s).
    bool read_co2_concentration(float &value);     // ppm
    bool read_temperature(float &value);           // C
    bool read_relative_humidity(float &value);     // %RH

private:
    TwoWire *_wire;
    uint8_t _address;

    bool sendCommand(uint16_t code, uint16_t maxDurationMs);
    bool readWord(uint8_t byteOffset, uint16_t &word);
    static uint8_t crc8(const uint8_t *data, uint8_t length);
};

#endif

