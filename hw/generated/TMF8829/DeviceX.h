#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

// I2C driver for DEVICE_X.
// The specification lists no registers, commands or measurements, so the
// driver offers device detection and raw register reads only.
class DeviceX {
public:
    DeviceX();

    // Waits for the power-up time and checks that the device acknowledges its
    // address. The sketch must call wire.begin() first.
    bool begin(TwoWire &wire = Wire, uint8_t address = 0x41);

    // Reads one 8-bit register into the low byte of value (high byte is 0).
    // Returns false on any bus error, leaving value unchanged.
    // Also returns false if begin() has not succeeded.
    bool readRegister(uint8_t reg, uint16_t &value);

private:
    TwoWire *_wire;
    uint8_t _address;
};

#endif
