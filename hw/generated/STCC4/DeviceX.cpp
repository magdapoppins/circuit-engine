#include "DeviceX.h"

namespace {

const uint16_t CMD_READ_MEASUREMENT = 0xEC05;
const uint16_t CMD_MEASURE_SINGLE_SHOT = 0x219D;

const uint16_t READ_MEASUREMENT_MS = 1;
const uint16_t MEASURE_SINGLE_SHOT_MS = 500;
const uint16_t POWER_UP_MS = 10;

const uint8_t RESPONSE_BYTES = 12;

const uint8_t OFFSET_CO2 = 0;
const uint8_t OFFSET_TEMPERATURE = 3;
const uint8_t OFFSET_HUMIDITY = 6;

// Each data word is two bytes, followed by its CRC byte.
const uint8_t WORD_STRIDE = 3;
// End of the last data word (and its CRC) that the spec defines. The spec
// does not describe the response bytes after this point.
const uint8_t DEFINED_BYTES = OFFSET_HUMIDITY + WORD_STRIDE;

const uint8_t CRC_POLYNOMIAL = 0x31;
const uint8_t CRC_INIT = 0xFF;
const uint8_t CRC_XOR_OUT = 0x00;

}  // namespace

DeviceX::DeviceX() : _wire(nullptr), _address(0x64) {}

bool DeviceX::begin(TwoWire &wire, uint8_t address) {
    _wire = &wire;
    _address = address;

    delay(POWER_UP_MS + 1);

    // The spec lists no start_writes, so only the address is checked.
    _wire->beginTransmission(_address);
    return _wire->endTransmission() == 0;
}

bool DeviceX::read_co2_concentration(float &value) {
    uint16_t word;
    if (!readWord(OFFSET_CO2, word)) {
        return false;
    }
    value = static_cast<float>(word);
    return true;
}

bool DeviceX::read_temperature(float &value) {
    uint16_t word;
    if (!readWord(OFFSET_TEMPERATURE, word)) {
        return false;
    }
    value = static_cast<float>(word) * 175.0f / 65535.0f - 45.0f;
    return true;
}

bool DeviceX::read_relative_humidity(float &value) {
    uint16_t word;
    if (!readWord(OFFSET_HUMIDITY, word)) {
        return false;
    }
    value = static_cast<float>(word) * 125.0f / 65535.0f - 6.0f;
    return true;
}

// Sends a two-byte command, then waits its maximum duration (plus 1 ms).
bool DeviceX::sendCommand(uint16_t code, uint16_t maxDurationMs) {
    if (_wire == nullptr) {
        return false;
    }
    _wire->beginTransmission(_address);
    _wire->write(static_cast<uint8_t>(code >> 8));
    _wire->write(static_cast<uint8_t>(code & 0xFF));
    if (_wire->endTransmission() != 0) {
        return false;
    }
    delay(maxDurationMs + 1);
    return true;
}

// Runs a single-shot measurement, reads the response and returns the
// CRC-checked, MSB-first data word that starts at byteOffset.
bool DeviceX::readWord(uint8_t byteOffset, uint16_t &word) {
    if (!sendCommand(CMD_MEASURE_SINGLE_SHOT, MEASURE_SINGLE_SHOT_MS)) {
        return false;
    }
    if (!sendCommand(CMD_READ_MEASUREMENT, READ_MEASUREMENT_MS)) {
        return false;
    }

    if (_wire->requestFrom(_address, RESPONSE_BYTES) != RESPONSE_BYTES) {
        return false;
    }

    uint8_t response[RESPONSE_BYTES];
    for (uint8_t i = 0; i < RESPONSE_BYTES; ++i) {
        if (_wire->available() <= 0) {
            return false;
        }
        response[i] = static_cast<uint8_t>(_wire->read());
    }

    // Verify the CRC of each data word that the spec defines.
    for (uint8_t i = 0; i < DEFINED_BYTES; i += WORD_STRIDE) {
        if (crc8(&response[i], 2) != response[i + 2]) {
            return false;
        }
    }

    word = static_cast<uint16_t>(
        (static_cast<uint16_t>(response[byteOffset]) << 8) |
        response[byteOffset + 1]);
    return true;
}

uint8_t DeviceX::crc8(const uint8_t *data, uint8_t length) {
    uint8_t crc = CRC_INIT;
    for (uint8_t i = 0; i < length; ++i) {
        crc ^= data[i];
        for (uint8_t bit = 0; bit < 8; ++bit) {
            if (crc & 0x80) {
                crc = static_cast<uint8_t>((crc << 1) ^ CRC_POLYNOMIAL);
            } else {
                crc = static_cast<uint8_t>(crc << 1);
            }
        }
    }
    return crc ^ CRC_XOR_OUT;
}

