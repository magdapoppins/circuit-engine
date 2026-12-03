#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

class DeviceX {
public:
    DeviceX();

    // Checks that the device acknowledges its address and turns the sensor on.
    // The caller must call wire.begin() first.
    bool begin(TwoWire &wire = Wire, uint8_t address = 0x29);

    // Reads one 8-bit register into the low byte of value.
    // Returns false on a bus error or if begin() has not succeeded.
    // value is left unchanged on failure.
    bool readRegister(uint8_t reg, uint16_t &value);

private:
    bool writeRegister(uint8_t reg, uint8_t data);

    TwoWire *_wire;
    uint8_t _address;
};

#endif
