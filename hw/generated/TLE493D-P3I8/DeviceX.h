#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

// Register-level I2C driver for DEVICE_X.
//
// Note: the DEVICE_X spec names the bus as SPI and lists no I2C address.
// This library uses register-pointer framing over I2C. It has not been
// confirmed that the device supports I2C. See README.md.
class DeviceX {
public:
    DeviceX();

    // Call wire.begin() before this. The spec gives no I2C address, so pass
    // the address to use; the default 0x00 is only a placeholder.
    bool begin(TwoWire &wire = Wire, uint8_t address = 0x00);

    // Reads one 8-bit register and checks the CRC byte that follows it.
    // On failure, returns false and leaves value unchanged.
    bool readRegister(uint8_t reg, uint16_t &value);

private:
    static uint8_t crc8(uint8_t data);

    TwoWire *_wire;
    uint8_t _address;
};

#endif
