#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

class DeviceX {
public:
    DeviceX();

    bool begin(TwoWire &wire = Wire, uint8_t address = 0x68);

    bool read_acceleration_x(float &value);   // g
    bool read_acceleration_y(float &value);   // g
    bool read_acceleration_z(float &value);   // g
    bool read_temperature(float &value);      // C
    bool read_angular_velocity_x(float &value);   // deg/s
    bool read_angular_velocity_y(float &value);   // deg/s
    bool read_angular_velocity_z(float &value);   // deg/s

private:
    TwoWire *_wire;
    uint8_t _address;

    bool writeRegister(uint8_t reg, uint8_t data);
    bool readRegisters(uint8_t reg, uint8_t *buffer, uint8_t count);
    bool readRaw(uint8_t reg, int16_t &raw);
    bool readScaled(uint8_t reg, double denominator, double offset, float &value);
};

#endif
