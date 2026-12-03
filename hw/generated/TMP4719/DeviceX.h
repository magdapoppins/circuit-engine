#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

class DeviceX {
public:
    DeviceX();

    // The caller must call wire.begin() first.
    bool begin(TwoWire &wire = Wire, uint8_t address = 0x4D);

    bool read_temperature(float &value);     // temperature in C (register 0x00)
    bool read_temperature_2(float &value);   // temperature in C (register 0x10)
    bool read_temperature_3(float &value);   // temperature in C (register 0x24)

private:
    TwoWire *_wire;
    uint8_t _address;

    bool readRegister(uint8_t reg, uint8_t &data);
    bool readMeasurement(uint8_t reg, uint8_t fieldMsb, uint8_t fieldLsb,
                         float scaleDenominator, float &value);
};

#endif
