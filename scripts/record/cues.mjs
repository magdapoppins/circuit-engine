// The same strings go on screen and in the voiceover script (docs/video/script.md).
export const demo = {
  mock: [
    'A part number. This TMP117 rehearsal shows the draft circuit and linked facts.',
    'Click Run. The mock ledger debits credits. Watch the lamps turn green, then the bus trace show an ACK.',
    'I flip one address pin. Static checks still pass. The firmware calls 0x48; the changed circuit puts the sensor at 0x49.',
    'The trace shows a NACK. The run is not proven. The reversal puts the credits back in the mock balance.',
    'atopile passes. PlatformIO passes. No ACK. We sell the run.',
  ],
  real: [
    'A part number. Keenable found the datasheet; our model read it.',
    'Click Run. Credits are debited. The firmware runs against the simulated I²C bus and checks the datasheet’s worked examples.',
    'I flip one address pin. Static checks still pass. The firmware calls 0x48; the changed circuit puts the sensor at 0x49.',
    'Nothing acknowledged. The run is not proven. The debit is reversed, and the credits come back.',
    'atopile passes. PlatformIO passes. No ACK. We sell the run.',
  ],
};

export const cards = {
  title: 'CIRCUIT ENGINE. First contact, or your credit back.',
  problem: 'In our baseline, a model used 4096 instead of 2700, making the decoded pressure read 34 percent low.',
  payment: 'With an empty balance, the API returns HTTP 402 and a CREEM checkout link. The request creates no debit.',
  agent: 'The agent hands the link to its owner. After the owner tops up and credits arrive, the agent retries the same kit request.',
  close: 'I²C on ESP32, in simulation, not on physical hardware. The circuit is a draft. First contact, or your credit back.',
};
