#include "DeviceX.h"

namespace {

const uint8_t REG_ACCEL_XOUT_H = 0x3B;
const uint8_t REG_ACCEL_YOUT_H = 0x3D;
const uint8_t REG_ACCEL_ZOUT_H = 0x3F;
const uint8_t REG_TEMP_OUT_H = 0x41;
const uint8_t REG_GYRO_XOUT_H = 0x43;
const uint8_t REG_GYRO_YOUT_H = 0x45;
const uint8_t REG_GYRO_ZOUT_H = 0x47;
const uint8_t REG_PWR_MGMT_1 = 0x6B;

const uint8_t PWR_MGMT_1_RESET = 0x40;
const uint8_t PWR_MGMT_1_MASK = 0x47;
const uint8_t PWR_MGMT_1_VALUE = 0x01;

const unsigned long POWER_UP_MS = 100;
const unsigned long CONVERSION_WAIT_MS = 30 + 1;

const double ACCEL_DENOMINATOR = 16384.0;
const double TEMP_DENOMINATOR = 340.0;
const double TEMP_OFFSET = 36.53;
const double GYRO_DENOMINATOR = 131.0;

}  // namespace

DeviceX::DeviceX() : _wire(nullptr), _address(0x68) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = nullptr;
    delay(POWER_UP_MS);

    wire.beginTransmission(address);
    if (wire.endTransmission() != 0) {
        return false;
    }

    _wire = &wire;
    _address = address;

    const uint8_t power = static_cast<uint8_t>(
        (PWR_MGMT_1_RESET & ~PWR_MGMT_1_MASK) | (PWR_MGMT_1_VALUE & PWR_MGMT_1_MASK));
    if (!writeRegister(REG_PWR_MGMT_1, power)) {
        _wire = nullptr;
        return false;
    }
    delay(CONVERSION_WAIT_MS);
    return true;
}

bool DeviceX::writeRegister(uint8_t reg, uint8_t data) {
    _wire->beginTransmission(_address);
    const bool queued = _wire->write(reg) == 1 && _wire->write(data) == 1;
    const bool acknowledged = _wire->endTransmission() == 0;
    return queued && acknowledged;
}

bool DeviceX::readRegisters(uint8_t reg, uint8_t *buffer, uint8_t count) {
    if (_wire == nullptr) {
        return false;
    }

    _wire->beginTransmission(_address);
    const bool queued = _wire->write(reg) == 1;
    const bool acknowledged = _wire->endTransmission() == 0;
    if (!queued || !acknowledged) {
        return false;
    }

    if (_wire->requestFrom(_address, count) != count || _wire->available() < count) {
        return false;
    }

    for (uint8_t i = 0; i < count; ++i) {
        const int byteRead = _wire->read();
        if (byteRead < 0) {
            return false;
        }
        buffer[i] = static_cast<uint8_t>(byteRead);
    }
    return true;
}

bool DeviceX::readRaw(uint8_t reg, int16_t &raw) {
    uint8_t data[2];
    if (!readRegisters(reg, data, 2)) {
        return false;
    }

    // Most significant byte first.
    const uint16_t word = static_cast<uint16_t>((static_cast<uint16_t>(data[0]) << 8) | data[1]);
    const int32_t extended = (word & 0x8000u) ? static_cast<int32_t>(word) - 65536
                                              : static_cast<int32_t>(word);
    raw = static_cast<int16_t>(extended);
    return true;
}

bool DeviceX::readScaled(uint8_t reg, double denominator, double offset, float &value) {
    int16_t raw = 0;
    if (!readRaw(reg, raw)) {
        return false;
    }
    value = static_cast<float>(static_cast<double>(raw) / denominator + offset);
    return true;
}

bool DeviceX::read_acceleration_x(float &value) {
    return readScaled(REG_ACCEL_XOUT_H, ACCEL_DENOMINATOR, 0.0, value);
}

bool DeviceX::read_acceleration_y(float &value) {
    return readScaled(REG_ACCEL_YOUT_H, ACCEL_DENOMINATOR, 0.0, value);
}

bool DeviceX::read_acceleration_z(float &value) {
    return readScaled(REG_ACCEL_ZOUT_H, ACCEL_DENOMINATOR, 0.0, value);
}

bool DeviceX::read_temperature(float &value) {
    return readScaled(REG_TEMP_OUT_H, TEMP_DENOMINATOR, TEMP_OFFSET, value);
}

bool DeviceX::read_angular_velocity_x(float &value) {
    return readScaled(REG_GYRO_XOUT_H, GYRO_DENOMINATOR, 0.0, value);
}

bool DeviceX::read_angular_velocity_y(float &value) {
    return readScaled(REG_GYRO_YOUT_H, GYRO_DENOMINATOR, 0.0, value);
}

bool DeviceX::read_angular_velocity_z(float &value) {
    return readScaled(REG_GYRO_ZOUT_H, GYRO_DENOMINATOR, 0.0, value);
}
