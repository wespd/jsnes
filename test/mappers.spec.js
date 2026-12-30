import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { isDeepStrictEqual } from "node:util";
import Mappers from "../src/mappers/index.js";
import NES from "../src/nes.js";
import NameTable from "../src/ppu/nametable.js";
import Tile from "../src/tile.js";

// Create a minimal mock NES sufficient for Mapper 0
function createMockNes() {
  return {
    cpu: {
      mem: new Array(0x10000).fill(0),
      dataBus: 0,
      IRQ_NORMAL: 0,
      IRQ_RESET: 2,
      requestIrq: function () {},
      clearIrq: function () {},
    },
    ppu: {
      vramMem: new Uint8Array(0x8000),
      vramMirrorTable: new Uint16Array(0x8000),
      ptTile: new Array(512).fill(null).map(() => new Tile()),
      scanline: 0,
      f_bgVisibility: 0,
      f_spVisibility: 0,
      f_spriteSize: 0,
      nameTable: [
        new NameTable(32, 32, "Nt0"),
        new NameTable(32, 32, "Nt1"),
        new NameTable(32, 32, "Nt2"),
        new NameTable(32, 32, "Nt3"),
      ],
      ntable1: [0, 1, 2, 3],
      triggerRendering: function () {},
      setMirroring: function () {},
      defineMirrorRegion: function (fromStart, toStart, size) {
        for (let i = 0; i < size; i++) {
          this.vramMirrorTable[fromStart + i] = toStart + i;
        }
      },
    },
    papu: {
      getLengthMax: function (value) {
        // Simplified length lookup — return something nonzero
        return (value >> 3) + 1;
      },
    },
    rom: {
      valid: true,
      romCount: 8, // 8 x 16K = 128K PRG ROM
      vromCount: 16, // 16 x 4K = 64K CHR ROM
      rom: [],
      vrom: [],
      vromTile: [],
      batteryRam: false,
      HORIZONTAL_MIRRORING: 1,
      VERTICAL_MIRRORING: 0,
      FOURSCREEN_MIRRORING: 2,
      SINGLESCREEN_MIRRORING: 3,
    },
    opts: {
      onBatteryRamWrite: function () {},
    },
  };
}

// Fill mock ROM with identifiable data so we can verify bank switching
function populateMockRom(mockNes) {
  for (let i = 0; i < mockNes.rom.romCount; i++) {
    mockNes.rom.rom[i] = new Uint8Array(16384);
    // Fill each 16K bank with a unique byte pattern based on bank index
    for (let j = 0; j < 16384; j++) {
      mockNes.rom.rom[i][j] = (i * 16 + (j & 0x0f)) & 0xff;
    }
  }
  for (let i = 0; i < mockNes.rom.vromCount; i++) {
    mockNes.rom.vrom[i] = new Uint8Array(4096);
    mockNes.rom.vromTile[i] = new Array(256).fill(null).map(() => new Tile());
    for (let j = 0; j < 4096; j++) {
      mockNes.rom.vrom[i][j] = (i + j) & 0xff;
    }
  }
}

function createMapper1Rom(prgBankCount, chrBankCount = 0) {
  const headerSize = 16;
  const prgBankSize = 16384;
  const chrBankSize = 8192;
  const data = new Uint8Array(
    headerSize + prgBankCount * prgBankSize + chrBankCount * chrBankSize,
  );

  data.set([0x4e, 0x45, 0x53, 0x1a]); // "NES" followed by the iNES terminator.
  data[4] = prgBankCount;
  data[5] = chrBankCount;
  data[6] = 0x10; // Mapper 1, horizontal mirroring.

  for (let bank = 0; bank < prgBankCount; bank++) {
    const start = headerSize + bank * prgBankSize;
    data.fill(bank, start, start + prgBankSize);
  }

  return data;
}

function loadMapper1Rom(prgBankCount, chrBankCount = 0) {
  const nes = new NES({
    onFrame: function () {},
    onAudioSample: function () {},
    emulateSound: false,
  });
  nes.loadROM(createMapper1Rom(prgBankCount, chrBankCount));
  return nes;
}

function writeMmc1Register(mapper, address, value) {
  // MMC1 accepts the register value least-significant bit first over five
  // consecutive CPU writes.
  for (let bit = 0; bit < 5; bit++) {
    mapper.write(address, (value >> bit) & 1);
  }
}

function assertPrgBanks(nes, lowBank, highBank) {
  assert.strictEqual(nes.cpu.mem[0x8000], lowBank);
  assert.strictEqual(nes.cpu.mem[0xbfff], lowBank);
  assert.strictEqual(nes.cpu.mem[0xc000], highBank);
  assert.strictEqual(nes.cpu.mem[0xffff], highBank);
}

// --- Test programs for a real NES ---
//
// The mock NES above has no PPU timing, so tests of scanline counters use a
// real NES running a tiny ROM that's built here. There's no assembler: the
// programs are arrays of 6502 machine code bytes, mostly made with poke().
// See https://www.nesdev.org/wiki/Instruction_reference

const RESET_ADDRESS = 0xe000;
const NMI_ADDRESS = 0xe400;
const IRQ_ADDRESS = 0xe800;
const PALETTE_ADDRESS = 0xf000;
const TILES_ADDRESS = 0xf100;
const OAM_ADDRESS = 0xf200;

const SEI = 0x78; // ignore IRQs
const CLI = 0x58; // allow IRQs
const NOP = 0xea;
const RTI = 0x40; // return from an interrupt handler

const lowByte = (address) => address & 0xff;
const highByte = (address) => address >> 8;

// LDA #value / STA address
function poke(address, value) {
  return [0xa9, value, 0x8d, lowByte(address), highByte(address)];
}

// BIT address: reads it, changing only flags.
function peek(address) {
  return [0x2c, lowByte(address), highByte(address)];
}

// JMP address
function jump(address) {
  return [0x4c, lowByte(address), highByte(address)];
}

// Build a ROM image with 32 KB of PRG ROM and 8 KB of CHR ROM. All the code
// and data is in the last 8 KB ($E000-$FFFF), which MMC3 and MMC5 both map
// there at power-on.
function createTestRom({
  mapper,
  reset = [SEI, ...jump(RESET_ADDRESS + 1)], // do nothing, forever
  nmi = [RTI],
  irq = [RTI],
  oam = [],
}) {
  const prgSize = 0x8000;
  const chrSize = 0x2000;
  const data = new Uint8Array(16 + prgSize + chrSize);
  data.set([0x4e, 0x45, 0x53, 0x1a, prgSize / 0x4000, chrSize / 0x2000]);
  data[6] = (mapper & 0x0f) << 4;
  data[7] = mapper & 0xf0;

  const put = (address, bytes) => data.set(bytes, 16 + address - 0x8000);
  put(RESET_ADDRESS, reset);
  put(NMI_ADDRESS, nmi);
  put(IRQ_ADDRESS, irq);
  for (let i = 0; i < 32; i++) put(PALETTE_ADDRESS + i, [(i * 7) & 0x3f]);
  for (let i = 0; i < 256; i++) put(TILES_ADDRESS + i, [(i * 29) & 0xff]);
  put(OAM_ADDRESS, new Array(256).fill(0xff)); // sprites off screen
  put(OAM_ADDRESS, oam);
  // The CPU's interrupt vectors: NMI, reset and IRQ.
  put(
    0xfffa,
    [NMI_ADDRESS, RESET_ADDRESS, IRQ_ADDRESS].flatMap((address) => [
      lowByte(address),
      highByte(address),
    ]),
  );

  // Any varied pattern will do for the tiles, so that a change in scrolling
  // or pattern table shows up in the picture.
  for (let i = 0; i < chrSize; i++) {
    data[16 + prgSize + i] = (i * 73 + (i >> 5) * 41) & 0xff;
  }
  return data;
}

// The start of a reset routine: load the palette, a nametable and the
// sprites, with rendering and interrupts off.
function setUpGraphics() {
  return [
    SEI,
    ...poke(0x4017, 0x40), // no IRQs from the APU's frame counter
    ...poke(0x2000, 0),
    ...poke(0x2001, 0),
    ...poke(0x2006, 0x3f), // palette RAM is at $3F00
    ...poke(0x2006, 0x00),
    ...[0xa2, 0x00], // LDX #0
    ...[0xbd, lowByte(PALETTE_ADDRESS), highByte(PALETTE_ADDRESS)], // LDA abs,X
    ...[0x8d, 0x07, 0x20], // STA $2007
    ...[0xe8, 0xe0, 0x20, 0xd0, 0xf5], // INX / CPX #32 / BNE to the LDA
    ...poke(0x2006, 0x20), // the first nametable is at $2000
    ...poke(0x2006, 0x00),
    ...[0xa0, 0x04, 0xa2, 0x00], // LDY #4 / LDX #0
    ...[0xbd, lowByte(TILES_ADDRESS), highByte(TILES_ADDRESS)], // LDA abs,X
    ...[0x8d, 0x07, 0x20], // STA $2007
    ...[0xe8, 0xd0, 0xf7], // INX / BNE to the LDA
    ...[0x88, 0xd0, 0xf4], // DEY / BNE to the LDA
    ...poke(0x2003, 0),
    ...poke(0x4014, highByte(OAM_ADDRESS)), // OAM DMA
  ];
}

function createTestNes(rom) {
  const nes = new NES({ emulateSound: false });
  nes.loadROM(rom);
  return nes;
}

// A NES with rendering off whose program does nothing, for tests that make
// the CPU's bus accesses themselves with cpu.read() and cpu.write(). Each of
// those takes one CPU cycle, or 3 PPU dots.
function createIdleNes(mapper, extraDots = 0) {
  const nes = createTestNes(createTestRom({ mapper }));
  // Start with a different CPU/PPU clock alignment (see runAccuracyCoin() in
  // accuracycoin.spec.js).
  for (let i = 0; i < extraDots; i++) nes.ppu._tick();
  nes.frame();
  nes.cpu.write(0x4017, 0x40); // no IRQs from the APU's frame counter
  nes.cpu.irqRequested = false;
  return nes;
}

// Run the dots that the PPU still owes: it normally lags behind the CPU (see
// "Catch-up" in ppu/index.js).
function catchUpPpu(nes) {
  nes.cpu.flushPpuCycles();
  nes.ppu.catchUp();
}

// Let CPU cycles pass until the PPU is on `line`, at `dot` or just after it.
function runToDot(nes, line, dot) {
  do {
    nes.cpu.read(0);
    catchUpPpu(nes);
  } while (nes.ppu.line !== line || nes.ppu.dot < dot);
}

// Point the PPU's address register (v) at `address`.
function setPpuAddress(nes, address) {
  nes.cpu.write(0x2006, highByte(address));
  nes.cpu.write(0x2006, lowByte(address));
}

function writeOam(nes, bytes) {
  nes.cpu.write(0x2003, 0);
  for (let i = 0; i < 256; i++) nes.cpu.write(0x2004, bytes[i] ?? 0xff);
}

// Count calls of the mapper's clockIrqCounter() from now on.
function countClocks(nes) {
  const clocks = { count: 0 };
  const clock = nes.mmap.clockIrqCounter;
  nes.mmap.clockIrqCounter = function () {
    clocks.count++;
    clock.call(this);
  };
  return clocks;
}

// Run the PPU in step with the CPU on every cycle. Normally it runs in
// batches and predicts when it will next do something that the CPU could
// notice, such as raising an IRQ. A prediction that's too late delays the
// IRQ, and then a normal run differs from one that never predicts.
function keepPpuInStep(nes) {
  nes.ppu._scheduleNextEvent = function () {
    this.nextEventDot = 0;
  };
  nes.ppu.nextEventDot = 0;
  nes.cpu.nextEvent = 0;
}

// Log the cycle on which the CPU starts each interrupt, and its handler. Use
// this after fromJSON(), which replaces nes.cpu.
function logInterrupts(nes) {
  const log = [];
  const cpu = nes.cpu;
  const interruptSequence = cpu._interruptSequence;
  cpu._interruptSequence = function (...args) {
    const cycle = this.cycles;
    interruptSequence.apply(this, args);
    log.push({ cycle, handler: this.REG_PC });
  };
  return log;
}

// Run both consoles and check that they draw the same frames and take the
// same interrupts on the same cycles. Returns the number of IRQs.
function assertSameRun(nesA, nesB, frames, name) {
  const logA = logInterrupts(nesA);
  const logB = logInterrupts(nesB);
  let irqs = 0;
  for (let i = 0; i < frames; i++) {
    logA.length = 0;
    logB.length = 0;
    nesA.frame();
    nesB.frame();
    assert.deepEqual(logA, logB, `${name}: interrupts, frame ${i}`);
    assert.ok(
      isDeepStrictEqual(nesA.ppu.buffer, nesB.ppu.buffer),
      `${name}: picture, frame ${i}`,
    );
    irqs += logA.filter(({ handler }) => handler === IRQ_ADDRESS).length;
  }
  return irqs;
}

// A random number generator with a seed (mulberry32), so that a failure can
// be repeated. Returns functions that pick an integer below n, and one of the
// arguments.
function createRandom(seed) {
  const below = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = (...options) => options[below(options.length)];
  return { below, pick };
}

// A main loop that does nothing useful. The CPU emulates each kind
// differently: it skips iterations of loops that only read, and answers some
// $2002 reads without catching the PPU up.
function randomMainLoop({ pick }, address) {
  const body = pick([], [0xe6, 0x10] /* INC $10 */, peek(0x2002));
  return [...body, ...jump(address)];
}

describe("Mappers", function () {
  let mapper = null;
  let mockNes = null;

  beforeEach(function () {
    // Create minimal mock NES with CPU memory
    mockNes = {
      cpu: {
        mem: new Array(0x10000).fill(0),
      },
      opts: {
        onBatteryRamWrite: function () {},
      },
    };
    mapper = new Mappers[0](mockNes);
  });

  describe("write", function () {
    it("does not modify ROM when writing to ROM addresses", function () {
      // Set up some ROM data at 0x8000
      let romAddress = 0x8000;
      let originalValue = 0x42;
      mockNes.cpu.mem[romAddress] = originalValue;

      // Attempt to write a different value
      let newValue = 0xff;
      mapper.write(romAddress, newValue);

      // Verify ROM was not modified
      assert.strictEqual(mockNes.cpu.mem[romAddress], originalValue);
    });

    it("does not modify ROM at high ROM addresses", function () {
      let romAddress = 0xfffc;
      let originalValue = 0xab;
      mockNes.cpu.mem[romAddress] = originalValue;

      mapper.write(romAddress, 0x00);

      assert.strictEqual(mockNes.cpu.mem[romAddress], originalValue);
    });

    it("allows writes to cartridge SRAM", function () {
      let sramAddress = 0x6000;
      mockNes.cpu.mem[sramAddress] = 0x00;

      mapper.write(sramAddress, 0x42);

      assert.strictEqual(mockNes.cpu.mem[sramAddress], 0x42);
    });

    it("allows writes to RAM", function () {
      let ramAddress = 0x0200;
      mockNes.cpu.mem[ramAddress] = 0x00;

      mapper.write(ramAddress, 0x42);

      assert.strictEqual(mockNes.cpu.mem[ramAddress & 0x7ff], 0x42);
    });
  });

  describe("writelow", function () {
    it("does not modify ROM when writing to ROM addresses", function () {
      let romAddress = 0x8000;
      let originalValue = 0x42;
      mockNes.cpu.mem[romAddress] = originalValue;

      mapper.writelow(romAddress, 0xff);

      assert.strictEqual(mockNes.cpu.mem[romAddress], originalValue);
    });
  });
});

// --- MMC1 (Mapper 1) Tests ---
describe("MMC1 (Mapper 1)", function () {
  it("preserves the established SUROM power-on mapping", function () {
    const nes = loadMapper1Rom(32);

    assertPrgBanks(nes, 0, 31);
  });

  it("maps both SUROM outer pages in every PRG mode", function () {
    const modes = [
      { control: 0x00, lower: [2, 3], upper: [18, 19] },
      { control: 0x04, lower: [2, 3], upper: [18, 19] },
      { control: 0x08, lower: [0, 3], upper: [16, 19] },
      { control: 0x0c, lower: [3, 15], upper: [19, 31] },
    ];

    for (const mode of modes) {
      const nes = loadMapper1Rom(32);

      writeMmc1Register(nes.mmap, 0x8000, mode.control);
      writeMmc1Register(nes.mmap, 0xe000, 3);
      writeMmc1Register(nes.mmap, 0xa000, 0x00);
      assertPrgBanks(nes, ...mode.lower);

      writeMmc1Register(nes.mmap, 0xa000, 0x10);
      assertPrgBanks(nes, ...mode.upper);
    }
  });

  it("reapplies a retained PRG bank when the SUROM outer page changes", function () {
    const nes = loadMapper1Rom(32);

    writeMmc1Register(nes.mmap, 0xe000, 5);
    assertPrgBanks(nes, 5, 15);

    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    assertPrgBanks(nes, 21, 31);
  });

  it("reapplies both PRG windows when the control mode changes", function () {
    const nes = loadMapper1Rom(32);

    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    writeMmc1Register(nes.mmap, 0xe000, 5);
    assertPrgBanks(nes, 21, 31);

    writeMmc1Register(nes.mmap, 0x8000, 0x08);
    assertPrgBanks(nes, 16, 21);

    writeMmc1Register(nes.mmap, 0x8000, 0x00);
    assertPrgBanks(nes, 20, 21);
  });

  it("does not apply SUROM outer banking to an ordinary MMC1 image", function () {
    const nes = loadMapper1Rom(8);

    assertPrgBanks(nes, 0, 7);
    writeMmc1Register(nes.mmap, 0xe000, 3);
    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    assertPrgBanks(nes, 3, 7);

    writeMmc1Register(nes.mmap, 0x8000, 0x08);
    assertPrgBanks(nes, 3, 7);
  });

  it("preserves legacy high-bit banking for 64-bank MMC1 images", function () {
    const nes = loadMapper1Rom(64, 1);

    writeMmc1Register(nes.mmap, 0x8000, 0x1c);
    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    writeMmc1Register(nes.mmap, 0xc000, 0x10);
    writeMmc1Register(nes.mmap, 0xe000, 2);

    assertPrgBanks(nes, 50, 63);
  });

  it("retains the existing 4 KB CHR-mode PRG mapping path", function () {
    const nes = loadMapper1Rom(32);

    writeMmc1Register(nes.mmap, 0x8000, 0x1c);
    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    writeMmc1Register(nes.mmap, 0xe000, 3);

    assertPrgBanks(nes, 19, 31);
  });

  it("requires both 32 PRG banks and CHR-RAM for SUROM outer banking", function () {
    const nes = loadMapper1Rom(32, 1);

    writeMmc1Register(nes.mmap, 0xe000, 3);
    writeMmc1Register(nes.mmap, 0xa000, 0x10);
    assertPrgBanks(nes, 3, 31);
  });

  it("reuses the saved PRG selection through the NES state API", function () {
    const rom = createMapper1Rom(32);
    const source = new NES({ emulateSound: false });
    source.loadROM(rom);
    writeMmc1Register(source.mmap, 0xe000, 5);
    const state = source.toJSON();

    const restored = new NES({ emulateSound: false });
    restored.loadROM(rom);
    restored.fromJSON(state);
    assertPrgBanks(restored, 5, 15);
    writeMmc1Register(restored.mmap, 0xa000, 0x10);

    assert.strictEqual(restored.mmap.romBankSelect, 5);
    assert.strictEqual(restored.mmap.romBankSelectValid, true);
    assertPrgBanks(restored, 21, 31);
  });

  it("does not remap legacy states from a stale PRG selection", function () {
    const rom = createMapper1Rom(32);
    const source = new NES({ emulateSound: false });
    source.loadROM(rom);
    writeMmc1Register(source.mmap, 0xe000, 5);
    source.mmap.loadRomBank(31, 0xc000);

    const legacyState = source.toJSON();
    legacyState.mmap.romBankSelect = 0;
    delete legacyState.mmap.romBankSelectValid;

    const restored = new NES({ emulateSound: false });
    restored.loadROM(rom);
    restored.fromJSON(legacyState);
    assertPrgBanks(restored, 5, 31);

    writeMmc1Register(restored.mmap, 0xa000, 0x10);
    assert.strictEqual(restored.mmap.romBankSelectValid, false);
    assertPrgBanks(restored, 5, 31);

    writeMmc1Register(restored.mmap, 0xe000, 5);
    assert.strictEqual(restored.mmap.romBankSelectValid, true);
    assertPrgBanks(restored, 21, 31);
  });
});

// --- MMC3 (Mapper 4) Tests ---
describe("MMC3 (Mapper 4)", function () {
  let mapper = null;
  let mockNes = null;

  beforeEach(function () {
    mockNes = createMockNes();
    populateMockRom(mockNes);
    mapper = new Mappers[4](mockNes);
    mockNes.mmap = mapper;
  });

  it("decodes bank select writes using masked MMC3 register addresses", function () {
    mapper.write(0x8002, 0x86); // should decode as $8000

    assert.strictEqual(mapper.command, 0x06);
    assert.strictEqual(mapper.prgAddressSelect, 0);
    assert.strictEqual(mapper.chrAddressSelect, 1);
  });

  it("decodes mirroring writes using masked MMC3 register addresses", function () {
    let mirroring = null;
    mockNes.ppu.setMirroring = function (mode) {
      mirroring = mode;
    };

    mapper.write(0xa002, 0x01); // should decode as $A000
    assert.strictEqual(mirroring, mockNes.rom.HORIZONTAL_MIRRORING);

    mapper.write(0xbffe, 0x00); // should decode as $A000
    assert.strictEqual(mirroring, mockNes.rom.VERTICAL_MIRRORING);
  });
});

// --- MMC3 IRQ counter ---
//
// The MMC3 counts rises of A12, bit 12 of the PPU's address bus, which
// normally happen once per scanline. The mmc3_test_2 ROMs (see
// nes-test-roms-mappers.spec.js) check most of this on the hardware's terms.
// These tests cover what they don't: the filter, the number of clocks per
// frame, save states, and whether the lazy PPU delivers IRQs on time.
// See https://www.nesdev.org/wiki/MMC3#IRQ_Specifics
describe("MMC3 IRQ counter", function () {
  describe("registers", function () {
    let nes = null;
    let mapper = null;

    beforeEach(function () {
      nes = createIdleNes(4);
      mapper = nes.mmap;
    });

    it("reloads from the latch, counts down and raises an IRQ at 0", function () {
      nes.cpu.write(0xc000, 2); // latch
      nes.cpu.write(0xc001, 0); // reload on the next clock
      nes.cpu.write(0xe001, 0); // enable IRQs

      const steps = [];
      for (let i = 0; i < 3; i++) {
        mapper.clockIrqCounter();
        steps.push([mapper.irqCounter, nes.cpu.irqRequested]);
      }
      assert.deepEqual(steps, [
        [2, false],
        [1, false],
        [0, true],
      ]);
    });

    it("raises an IRQ on every clock with a latch of 0", function () {
      nes.cpu.write(0xc000, 0);
      nes.cpu.write(0xc001, 0);
      for (let i = 0; i < 3; i++) {
        nes.cpu.write(0xe000, 0); // acknowledge the last IRQ
        nes.cpu.write(0xe001, 0);
        assert.equal(nes.cpu.irqRequested, false);
        mapper.clockIrqCounter();
        assert.equal(nes.cpu.irqRequested, true);
      }
    });

    it("doesn't change the counter on a $C000 write", function () {
      nes.cpu.write(0xc000, 5);
      nes.cpu.write(0xc001, 0);
      mapper.clockIrqCounter();
      mapper.clockIrqCounter();
      assert.equal(mapper.irqCounter, 4);

      nes.cpu.write(0xc000, 1);
      assert.equal(mapper.irqCounter, 4);
      assert.equal(mapper.irqLatchValue, 1);
    });

    it("clears the counter on a $C001 write without raising an IRQ", function () {
      nes.cpu.write(0xc000, 5);
      nes.cpu.write(0xc001, 0);
      nes.cpu.write(0xe001, 0);
      mapper.clockIrqCounter();
      assert.equal(mapper.irqCounter, 5);

      nes.cpu.write(0xc001, 0xff); // the value is ignored
      assert.equal(mapper.irqCounter, 0);
      assert.equal(mapper.irqLatchValue, 5);
      assert.equal(nes.cpu.irqRequested, false);
    });

    it("keeps counting while IRQs are disabled", function () {
      nes.cpu.write(0xc000, 1);
      nes.cpu.write(0xc001, 0);
      nes.cpu.write(0xe000, 0); // disable IRQs

      const counts = [];
      for (let i = 0; i < 4; i++) {
        mapper.clockIrqCounter();
        counts.push(mapper.irqCounter);
      }
      assert.deepEqual(counts, [1, 0, 1, 0]);
      assert.equal(nes.cpu.irqRequested, false);
    });
  });

  describe("A12 changes made by the CPU", function () {
    // While the PPU isn't rendering, its address bus shows v, the address
    // that the CPU sets through $2006 and that $2007 accesses increment.

    it("is clocked when a $2006 write raises A12, and only then", function () {
      const nes = createIdleNes(4);
      const clocks = countClocks(nes);
      setPpuAddress(nes, 0x0000);
      assert.equal(clocks.count, 0);
      setPpuAddress(nes, 0x1000); // 0 to 1
      assert.equal(clocks.count, 1);
      setPpuAddress(nes, 0x1fff); // stays 1
      setPpuAddress(nes, 0x0000); // 1 to 0
      assert.equal(clocks.count, 1);
    });

    it("is clocked when a $2007 access increments v to $1000", function () {
      const accesses = {
        read: (nes) => nes.cpu.read(0x2007),
        write: (nes) => nes.cpu.write(0x2007, 0),
      };
      for (const [name, access] of Object.entries(accesses)) {
        const nes = createIdleNes(4);
        const clocks = countClocks(nes);
        setPpuAddress(nes, 0x0fff);
        assert.equal(clocks.count, 0, name);
        access(nes);
        assert.equal(nes.ppu.vramAddress, 0x1000, name);
        assert.equal(clocks.count, 1, name);
      }
    });

    it("works for mapper 118, which contains an MMC3", function () {
      const nes = createIdleNes(118);
      assert.equal(nes.mmap.constructor.mapperName, "TxSROM");
      const clocks = countClocks(nes);
      setPpuAddress(nes, 0x1000);
      assert.equal(clocks.count, 1);
    });

    // The next two have fixed expected results because the "in step" tests
    // below can't find a wrong rule for A12: both of their runs would follow
    // it. Games write $2006 during rendering to split the screen.

    it("ignores $2006 writes while the PPU is rendering", function () {
      // Both pattern tables at $0000, so fetches never raise A12 either.
      const nes = createIdleNes(4);
      nes.cpu.write(0x2000, 0x00);
      nes.cpu.write(0x2001, 0x18); // show the background and sprites
      runToDot(nes, 100, 20);
      setPpuAddress(nes, 0x0000);
      assert.equal(nes.ppu.vramAddress & 0x1000, 0);

      const clocks = countClocks(nes);
      setPpuAddress(nes, 0x1000);
      assert.equal(nes.ppu.vramAddress & 0x1000, 0x1000);
      assert.equal(nes.ppu.line, 100);
      runToDot(nes, 101, 0);
      assert.equal(clocks.count, 0);
    });

    it("is clocked when turning rendering off puts v back on the bus", function () {
      const nes = createIdleNes(4);
      nes.cpu.write(0x2000, 0x00);
      nes.cpu.write(0x2001, 0x18);
      runToDot(nes, 100, 20);
      setPpuAddress(nes, 0x1000);

      const clocks = countClocks(nes);
      nes.cpu.write(0x2001, 0x00);
      runToDot(nes, 100, 60);
      assert.equal(clocks.count, 1);
      runToDot(nes, 245, 0);
      assert.equal(clocks.count, 1);
    });
  });

  it("ignores a rise after A12 was low for less than 9 dots", function () {
    // CPU accesses are 3 dots apart, so tell the PPU directly.
    const nes = createIdleNes(4);
    catchUpPpu(nes);
    const ppu = nes.ppu;
    const clocks = countClocks(nes);
    let time = ppu.dotsRun;
    ppu._setA12(1, time); // it has been low since power-on
    assert.equal(clocks.count, 1);

    clocks.count = 0;
    time += 10;
    ppu._setA12(0, time);
    ppu._setA12(1, time + 8);
    assert.equal(clocks.count, 0);

    time += 20;
    ppu._setA12(0, time);
    ppu._setA12(1, time + 9);
    assert.equal(clocks.count, 1);
  });

  describe("clocks per frame", function () {
    // `control` is the $2000 value: bit 3 is the pattern table of 8x8
    // sprites, bit 4 that of the background, and bit 5 selects 8x16 sprites.
    function clocksPerFrame(control, oam = []) {
      const nes = createIdleNes(4);
      writeOam(nes, oam);
      nes.cpu.write(0x2000, control);
      nes.cpu.write(0x2005, 0); // no scrolling
      nes.cpu.write(0x2005, 0);
      nes.cpu.write(0x2001, 0x18);
      // Let rendering settle.
      nes.frame();
      nes.frame();
      catchUpPpu(nes);
      // v is on the bus during VBlank, so its bit 12 matters too.
      assert.equal(nes.ppu.vramAddress & 0x1000, 0);

      const clocks = countClocks(nes);
      const counts = [];
      for (let i = 0; i < 2; i++) {
        clocks.count = 0;
        nes.frame();
        catchUpPpu(nes);
        counts.push(clocks.count);
      }
      assert.equal(counts[0], counts[1]); // odd and even frames
      return counts[0];
    }

    // Eight sprites side by side, on 16 lines when they're 8x16. That's the
    // most a line can have, so there are no unused slots on those lines.
    function rowOfSprites(tiles) {
      return tiles.flatMap((tile, i) => [100, tile, 0, i * 16]);
    }

    it("has one per rendered line with sprites at $1000", function () {
      // 240 visible lines and the pre-render line.
      assert.equal(clocksPerFrame(0x08), 241);
    });

    it("has one more with the background at $1000", function () {
      // This is a known simplification, not what the hardware does on every
      // frame. A12 is low throughout VBlank here, so the first background
      // tile of the pre-render line clocks the counter as well as the first
      // tile fetched for line 0. nesdev says that real hardware does that
      // "every other vertical redraw", which would be 241 and 242 in turn.
      // Never doing it (241) fails mmc3_test_2/4-scanline_timing. See
      // PPU._trackA12().
      assert.equal(clocksPerFrame(0x10), 242);
    });

    it("has one per rendered line with 8x16 sprites off screen", function () {
      // Unused sprite slots fetch tile $FF, which is in the table at $1000.
      assert.equal(clocksPerFrame(0x20), 241);
    });

    it("has none with everything at $0000", function () {
      assert.equal(clocksPerFrame(0x00), 0);
    });

    it("has up to four per line with 8x16 sprites from both tables", function () {
      // Bit 0 of an 8x16 sprite's tile number selects its table. Alternating
      // them raises A12 four times, 16 dots apart, on 16 of the 241 lines.
      const oam = rowOfSprites([0, 1, 2, 3, 4, 5, 6, 7]);
      assert.equal(clocksPerFrame(0x20, oam), 241 - 16 + 16 * 4);
    });

    it("has none on lines full of 8x16 sprites from $0000", function () {
      const oam = rowOfSprites([0, 2, 4, 6, 8, 10, 12, 14]);
      assert.equal(clocksPerFrame(0x20, oam), 241 - 16);
    });
  });

  describe("save states", function () {
    // As a host would store it.
    const saveState = (nes) => JSON.parse(JSON.stringify(nes.toJSON()));

    function restoreState(rom, state) {
      const nes = createTestNes(rom);
      nes.fromJSON(state);
      return nes;
    }

    // Sets the counter up once and then leaves it running, with an IRQ every
    // 8 clocks that changes the colors (bits 5-7 of $2001 tint the screen).
    function createFreeRunningRom() {
      const reset = [
        ...setUpGraphics(),
        ...poke(0xc000, 7),
        ...poke(0xc001, 0),
        ...poke(0xe001, 0),
        ...poke(0x2000, 0x88), // NMI on, sprites at $1000
        ...poke(0x2001, 0x1e),
        CLI,
      ];
      return createTestRom({
        mapper: 4,
        reset: [...reset, ...jump(RESET_ADDRESS + reset.length)],
        nmi: [
          ...poke(0x2005, 0),
          ...poke(0x2005, 0),
          ...poke(0x2001, 0x1e),
          RTI,
        ],
        irq: [
          ...poke(0xe000, 0),
          ...poke(0xe001, 0),
          ...poke(0x2001, 0x3e),
          RTI,
        ],
      });
    }

    it("continues identically with a reload pending", function () {
      const rom = createFreeRunningRom();
      const nes = createTestNes(rom);
      for (let i = 0; i < 6; i++) nes.frame();
      assert.notEqual(nes.mmap.irqCounter, 0);
      nes.cpu.write(0xc001, 0);

      const restored = restoreState(rom, saveState(nes));
      assert.equal(restored.mmap.irqCounter, 0);
      assert.equal(restored.mmap.irqLatchValue, 7);
      const irqs = assertSameRun(nes, restored, 30, "restored");
      assert.ok(irqs >= 30, `only ${irqs} IRQs`);
    });

    it("remembers how long A12 has been low", function () {
      const rom = createTestRom({ mapper: 4 });
      const nes = createIdleNes(4);
      setPpuAddress(nes, 0x1000);
      setPpuAddress(nes, 0x0000);
      const state = saveState(nes);
      assert.equal(state.ppu.a12LowDots, 3);

      // The second of these $2006 writes raises A12 after 6 dots: too soon.
      const restored = restoreState(rom, state);
      const clocks = countClocks(restored);
      setPpuAddress(restored, 0x1000);
      assert.equal(restored.ppu.a12High, true);
      assert.equal(clocks.count, 0);
    });

    it("keeps the A12 fields through JSON", function () {
      // Stop during a pattern fetch from $1000, while v is $0000. A12 is high
      // then, but a state without the fields would be loaded with it low.
      const rom = createTestRom({ mapper: 4 });
      const nes = createIdleNes(4);
      nes.cpu.write(0x2000, 0x10); // background at $1000
      nes.cpu.write(0x2001, 0x18);
      runToDot(nes, 100, 20);
      while (!nes.ppu.a12High) {
        nes.cpu.read(0);
        catchUpPpu(nes);
      }
      const state = saveState(nes);
      assert.equal(state.ppu.a12High, true);
      assert.ok(state.ppu.a12LowDots > 0);

      const again = saveState(restoreState(rom, state));
      assert.equal(again.ppu.a12High, state.ppu.a12High);
      assert.equal(again.ppu.a12LowDots, state.ppu.a12LowDots);
    });

    it("loads version 2 states from before the A12 fields existed", function () {
      const rom = createFreeRunningRom();
      const nes = createTestNes(rom);
      for (let i = 0; i < 6; i++) nes.frame();
      const state = saveState(nes);
      assert.equal(state.version, 2);
      delete state.ppu.a12High;
      delete state.ppu.a12LowDots;

      const restored = restoreState(rom, state);
      const check = () => {
        assert.equal(typeof restored.ppu.a12High, "boolean");
        for (const value of [
          restored.ppu.a12LowSince,
          restored.mmap.irqCounter,
          restored.mmap.irqLatchValue,
          restored.mmap.irqEnable,
        ]) {
          assert.ok(Number.isFinite(value), `${value}`);
        }
      };
      check();
      const log = logInterrupts(restored);
      for (let i = 0; i < 3; i++) restored.frame();
      check();
      assert.ok(log.some(({ handler }) => handler === IRQ_ADDRESS));
    });
  });

  describe("IRQ timing with the lazy PPU", function () {
    // A program that sets the PPU and the counter up at random, and changes
    // them again in its interrupt handlers.
    function createRandomRom(seed) {
      const random = createRandom(seed);
      const { below, pick } = random;
      // 8x16 sprites get the largest share because their clocks are the
      // hardest to predict: a line can have from none to four.
      const spriteSize = pick(0x00, 0x20, 0x20);
      const control = () => 0x80 | spriteSize | pick(0x00, 0x08, 0x10, 0x18);
      const latch = () => pick(below(4), below(16), below(64));

      // Rows of eight sprites that share their lines. In most programs their
      // tile numbers alternate between even and odd, which for 8x16 sprites
      // means between the two pattern tables.
      const alternate = below(4) !== 0;
      const oam = [];
      for (let row = 0; row < 8; row++) {
        const y = below(232);
        for (let i = 0; i < 8; i++) {
          const tile = alternate ? (below(128) << 1) | (i & 1) : below(256);
          oam.push(y, tile, below(4), below(256));
        }
      }

      const change = () =>
        pick(
          () => poke(0x2000, control()),
          () => poke(0x2001, pick(0x1e, 0x1e, 0x18, 0x08, 0x10, 0x00)),
          () => [...poke(0x2006, below(0x40)), ...poke(0x2006, below(256))],
          () => [...poke(0x2005, below(256)), ...poke(0x2005, below(240))],
          () => poke(0xc000, latch()),
          () => poke(0xc001, 0),
          () => new Array(below(60)).fill(NOP),
        )();
      const changes = (n) => Array.from({ length: below(n) }, change).flat();

      const reset = [
        ...setUpGraphics(),
        ...poke(0xc000, latch()),
        ...poke(0xc001, 0),
        ...poke(0xe001, 0),
        ...poke(0x2000, control()),
        CLI,
      ];
      return createTestRom({
        mapper: 4,
        reset: [
          ...reset,
          ...randomMainLoop(random, RESET_ADDRESS + reset.length),
        ],
        nmi: [
          ...peek(0x2002),
          ...poke(0x2005, below(256)),
          ...poke(0x2005, below(240)),
          ...poke(0x2000, control()),
          ...poke(0x2001, 0x1e),
          ...changes(3),
          ...poke(0xe001, 0),
          RTI,
        ],
        irq: [
          ...poke(0xe000, 0), // acknowledge
          ...changes(3),
          ...poke(0xe001, 0),
          ...changes(3),
          RTI,
        ],
        oam,
      });
    }

    it("matches a PPU that's always in step, for random programs", function () {
      let irqs = 0;
      for (let seed = 1; seed <= 100; seed++) {
        const rom = createRandomRom(seed);
        const nes = createTestNes(rom);
        const inStep = createTestNes(rom);
        keepPpuInStep(inStep);
        irqs += assertSameRun(nes, inStep, 12, `seed ${seed}`);
      }
      assert.ok(irqs > 10000, `only ${irqs} IRQs`);
    });

    // When rendering stops at the end of line 239, v goes back on the bus, so
    // A12 can rise at line 240, dot 0. This enables IRQs around then, one CPU
    // cycle later on each frame. Random programs rarely do.
    function sweepIrqEnable(extraDots, inStep) {
      const nes = createIdleNes(4, extraDots);
      if (inStep) keepPpuInStep(nes);
      const { cpu, ppu, mmap } = nes;
      cpu.write(0xc000, 0); // an IRQ on every clock
      cpu.write(0xc001, 0);
      cpu.write(0x2000, 0x08); // sprites at $1000, background at $0000
      cpu.write(0x2005, 0);
      cpu.write(0x2005, 1); // makes bit 12 of v 1 at line 240
      cpu.write(0x2001, 0x18);

      // Note where the PPU is when each write reaches the mapper.
      let position = null;
      const write = mmap.write;
      mmap.write = function (address, value) {
        if (address === 0xe001) position = { line: ppu.line, dot: ppu.dot };
        write.call(this, address, value);
      };

      const results = [];
      for (let delay = 0; delay < 12; delay++) {
        cpu.write(0xe000, 0);
        runToDot(nes, 239, 318);
        for (let i = 0; i < delay; i++) cpu.read(0);
        cpu.write(0xe001, 0);
        const start = cpu.cycles;
        while (!cpu.irqRequested) {
          cpu.read(0);
          assert.ok(cpu.cycles - start < 30000, "no IRQ");
        }
        results.push({ ...position, wait: cpu.cycles - start });
      }
      return results;
    }

    it("is on time when IRQs are enabled at the end of line 239", function () {
      const results = [];
      // One CPU cycle is 3 dots, so a single alignment may miss some dots.
      for (const extraDots of [0, 1, 2]) {
        const normal = sweepIrqEnable(extraDots, false);
        const inStep = sweepIrqEnable(extraDots, true);
        assert.deepEqual(normal, inStep, `${extraDots} extra dots`);
        results.push(...normal);
      }
      // A write at dot 338 takes dots 338-340, so the prediction is made just
      // before line 240, dot 0, whose clock must not be missed. The sweep
      // proves nothing unless it gets there.
      const critical = results.filter((r) => r.line === 239 && r.dot === 338);
      assert.ok(critical.length > 0, "never wrote at line 239, dot 338");
      for (const { wait } of critical) assert.equal(wait, 1);
    });

    // Turning rendering on in the middle of a line leaves A12 in a state that
    // normal rendering never does, such as low for a long time just before a
    // line that starts with a background tile from $1000.
    function sweepRenderingEnable(control, latch, inStep) {
      const nes = createIdleNes(4);
      if (inStep) keepPpuInStep(nes);
      const { cpu } = nes;
      cpu.write(0x2000, control);
      cpu.write(0xc000, latch);
      const waits = [];
      for (let i = 0; i < 230; i++) {
        cpu.write(0x2001, 0x00);
        setPpuAddress(nes, 0x0000); // A12 low
        cpu.write(0xe000, 0);
        cpu.write(0xc001, 0);
        cpu.write(0xe001, 0);
        // Start each try at a different dot, on any line.
        for (let j = 0; j < i % 115; j++) cpu.read(0);
        cpu.write(0x2001, 0x18);
        const start = cpu.cycles;
        while (!cpu.irqRequested && cpu.cycles - start < 600) cpu.read(0);
        waits.push(cpu.cycles - start);
      }
      return waits;
    }

    it("is on time when rendering is turned on in the middle of a line", function () {
      // Every combination of pattern tables, for 8x8 and 8x16 sprites.
      for (const control of [0x00, 0x08, 0x10, 0x18, 0x20, 0x30]) {
        for (const latch of [0, 1, 4]) {
          assert.deepEqual(
            sweepRenderingEnable(control, latch, false),
            sweepRenderingEnable(control, latch, true),
            `$2000 = ${control}, latch ${latch}`,
          );
        }
      }
    });
  });
});

// --- MMC5 (Mapper 5) Tests ---
describe("MMC5 (Mapper 5)", function () {
  let mapper = null;
  let mockNes = null;

  beforeEach(function () {
    mockNes = createMockNes();
    populateMockRom(mockNes);
    mapper = new Mappers[5](mockNes);
    mockNes.mmap = mapper;
    // Initialize vramMirrorTable to identity
    for (let i = 0; i < 0x8000; i++) {
      mockNes.ppu.vramMirrorTable[i] = i;
    }
  });

  describe("hardware multiplier ($5205/$5206)", function () {
    it("returns product of two values", function () {
      mapper.write(0x5205, 20);
      mapper.write(0x5206, 13);
      // 20 * 13 = 260 = 0x0104
      assert.strictEqual(mapper.load(0x5205), 0x04); // low byte
      assert.strictEqual(mapper.load(0x5206), 0x01); // high byte
    });

    it("handles 0xFF * 0xFF", function () {
      mapper.write(0x5205, 0xff);
      mapper.write(0x5206, 0xff);
      // 255 * 255 = 65025 = 0xFE01
      assert.strictEqual(mapper.load(0x5205), 0x01);
      assert.strictEqual(mapper.load(0x5206), 0xfe);
    });

    it("handles multiplication by zero", function () {
      mapper.write(0x5205, 0);
      mapper.write(0x5206, 42);
      assert.strictEqual(mapper.load(0x5205), 0x00);
      assert.strictEqual(mapper.load(0x5206), 0x00);
    });

    it("defaults to 0x00 * 0x00 on power-up", function () {
      // Power-on default: $5205=$00, $5206=$00 → product = $0000
      assert.strictEqual(mapper.load(0x5205), 0x00);
      assert.strictEqual(mapper.load(0x5206), 0x00);
    });
  });

  describe("scanline IRQ ($5203/$5204)", function () {
    it("reports no IRQ pending and no in-frame initially", function () {
      let val = mapper.load(0x5204);
      assert.strictEqual(val & 0x80, 0); // no IRQ pending
      assert.strictEqual(val & 0x40, 0); // not in-frame
    });

    it("sets in-frame flag on first clockIrqCounter call at scanline 20", function () {
      mockNes.ppu.scanline = 20;
      mockNes.ppu.f_bgVisibility = 1;
      mapper.clockIrqCounter();

      // Read $5204 during rendering to see in-frame flag
      let val = mapper.load(0x5204);
      assert.strictEqual(val & 0x40, 0x40); // in-frame set
    });

    it("fires IRQ when scanline counter matches target", function () {
      let irqFired = false;
      mockNes.cpu.requestIrq = function () {
        irqFired = true;
      };

      // Set target scanline to 5
      mapper.write(0x5203, 5);
      // Enable IRQ
      mapper.write(0x5204, 0x80);

      // Simulate pre-render scanline 20 (resets counter)
      mockNes.ppu.scanline = 20;
      mapper.clockIrqCounter();

      // Simulate visible scanlines 21-25 (counter goes 1,2,3,4,5)
      for (let s = 21; s <= 25; s++) {
        mockNes.ppu.scanline = s;
        mapper.clockIrqCounter();
      }

      assert.ok(irqFired, "IRQ should have fired at scanline counter = 5");
    });

    it("does not fire IRQ when disabled", function () {
      let irqFired = false;
      mockNes.cpu.requestIrq = function () {
        irqFired = true;
      };

      mapper.write(0x5203, 3);
      // Do NOT enable IRQ (leave $5204 bit 7 clear)

      mockNes.ppu.scanline = 20;
      mapper.clockIrqCounter();
      for (let s = 21; s <= 23; s++) {
        mockNes.ppu.scanline = s;
        mapper.clockIrqCounter();
      }

      assert.ok(!irqFired, "IRQ should not fire when disabled");
      // But IRQ pending flag should still be set
      let val = mapper.load(0x5204);
      assert.strictEqual(val & 0x80, 0x80, "IRQ pending flag should be set");
    });

    it("target $00 never matches (special case)", function () {
      mapper.write(0x5203, 0x00);
      mapper.write(0x5204, 0x80);

      mockNes.ppu.scanline = 20;
      mapper.clockIrqCounter();
      for (let s = 21; s <= 260; s++) {
        mockNes.ppu.scanline = s;
        mapper.clockIrqCounter();
      }

      let val = mapper.load(0x5204);
      assert.strictEqual(val & 0x80, 0, "IRQ pending should never be set");
    });

    it("reading $5204 clears IRQ pending flag", function () {
      mapper.write(0x5203, 1);
      mapper.write(0x5204, 0x80);

      mockNes.ppu.scanline = 20;
      mapper.clockIrqCounter();
      mockNes.ppu.scanline = 21;
      mapper.clockIrqCounter(); // counter=1, should match

      let val1 = mapper.load(0x5204);
      assert.strictEqual(val1 & 0x80, 0x80, "IRQ pending on first read");

      let val2 = mapper.load(0x5204);
      assert.strictEqual(val2 & 0x80, 0, "IRQ pending cleared after read");
    });

    it("clears in-frame flag outside rendering", function () {
      // Set in-frame by clocking during rendering
      mockNes.ppu.scanline = 20;
      mockNes.ppu.f_bgVisibility = 1;
      mapper.clockIrqCounter();

      // Now simulate VBlank: scanline outside rendering range
      mockNes.ppu.scanline = 0;
      mockNes.ppu.f_bgVisibility = 0;
      let val = mapper.load(0x5204);
      assert.strictEqual(
        val & 0x40,
        0,
        "in-frame should be clear during VBlank",
      );
    });
  });

  describe("PRG RAM protection ($5102/$5103)", function () {
    it("blocks PRG RAM writes when protection is not unlocked", function () {
      // Default: both protect registers are 0, so writes are blocked
      mapper.write(0x6000, 0x42);
      assert.strictEqual(mapper.load(0x6000), 0, "write blocked by default");
    });

    it("allows PRG RAM writes when both protection registers are set", function () {
      mapper.write(0x5102, 0x02); // must be %10
      mapper.write(0x5103, 0x01); // must be %01
      mapper.write(0x6000, 0x42);
      assert.strictEqual(mapper.load(0x6000), 0x42);
    });

    it("blocks writes if only one protection register is set", function () {
      mapper.write(0x5102, 0x02);
      // $5103 still default 0
      mapper.write(0x6000, 0x42);
      assert.strictEqual(
        mapper.load(0x6000),
        0,
        "write blocked with partial unlock",
      );
    });
  });

  describe("PRG banking modes ($5100, $5114-$5117)", function () {
    it("mode 3: four independent 8K banks", function () {
      mapper.write(0x5100, 3); // 8K mode

      // Map bank 0 (ROM) to $8000 — bit 7 set for ROM
      mapper.write(0x5114, 0x80 | 0);
      // Map bank 2 (ROM) to $A000
      mapper.write(0x5115, 0x80 | 2);
      // Map bank 4 (ROM) to $C000
      mapper.write(0x5116, 0x80 | 4);
      // Map bank 6 (ROM) to $E000
      mapper.write(0x5117, 6);

      // Verify each region reads from the correct 8K ROM bank.
      // Bank 0 is in 16K ROM bank 0, offset 0
      // rom[0][0] = (0*16 + 0) = 0x00
      assert.strictEqual(mapper.load(0x8000), mockNes.rom.rom[0][0]);
      // Bank 2 is in 16K ROM bank 1, offset 0
      assert.strictEqual(mapper.load(0xa000), mockNes.rom.rom[1][0]);
      // Bank 4 is in 16K ROM bank 2, offset 0
      assert.strictEqual(mapper.load(0xc000), mockNes.rom.rom[2][0]);
      // Bank 6 is in 16K ROM bank 3, offset 0
      assert.strictEqual(mapper.load(0xe000), mockNes.rom.rom[3][0]);
    });

    it("mode 3: PRG RAM bank at $8000 when bit 7 is clear", function () {
      mapper.write(0x5100, 3);
      mapper.write(0x5102, 0x02); // unlock RAM writes
      mapper.write(0x5103, 0x01);

      // Map RAM bank 0 to $8000 (bit 7 clear = RAM)
      mapper.write(0x5114, 0x00);

      // Write to the RAM-mapped region
      mapper.write(0x8000, 0xab);
      assert.strictEqual(mapper.load(0x8000), 0xab);
    });

    it("$5117 always selects ROM regardless of bit 7", function () {
      mapper.write(0x5100, 3);
      // Even writing 0 (bit 7 clear) to $5117 should still read ROM
      mapper.write(0x5117, 0x00);
      // Bank 0 of ROM: rom[0][0]
      assert.strictEqual(mapper.load(0xe000), mockNes.rom.rom[0][0]);
    });
  });

  describe("PRG RAM banking ($5113)", function () {
    it("banks PRG RAM into $6000-$7FFF", function () {
      mapper.write(0x5102, 0x02);
      mapper.write(0x5103, 0x01);

      // Write to bank 0
      mapper.write(0x5113, 0);
      mapper.write(0x6000, 0xaa);
      assert.strictEqual(mapper.load(0x6000), 0xaa);

      // Switch to bank 1 and write different data
      mapper.write(0x5113, 1);
      mapper.write(0x6000, 0xbb);
      assert.strictEqual(mapper.load(0x6000), 0xbb);

      // Switch back to bank 0 and verify original data
      mapper.write(0x5113, 0);
      assert.strictEqual(mapper.load(0x6000), 0xaa);
    });
  });

  describe("ExRAM ($5C00-$5FFF)", function () {
    it("mode 2: readable and writable as general-purpose RAM", function () {
      mapper.write(0x5104, 2); // mode 2
      mapper.write(0x5c00, 0x42);
      assert.strictEqual(mapper.load(0x5c00), 0x42);
      mapper.write(0x5cff, 0xab);
      assert.strictEqual(mapper.load(0x5cff), 0xab);
    });

    it("mode 3: readable but writes have no effect", function () {
      mapper.write(0x5104, 2); // mode 2 to write initial data
      mapper.write(0x5c00, 0x42);

      mapper.write(0x5104, 3); // switch to mode 3 (read-only)
      mapper.write(0x5c00, 0xff); // this write should be ignored
      assert.strictEqual(mapper.load(0x5c00), 0x42);
    });

    it("modes 0/1: returns open bus on read", function () {
      mapper.write(0x5104, 0); // mode 0
      mockNes.cpu.dataBus = 0x37;
      assert.strictEqual(mapper.load(0x5c00), 0x37, "mode 0 returns open bus");

      mapper.write(0x5104, 1); // mode 1
      mockNes.cpu.dataBus = 0x99;
      assert.strictEqual(mapper.load(0x5c00), 0x99, "mode 1 returns open bus");
    });

    it("modes 0/1: writes $00 when not in-frame", function () {
      mapper.write(0x5104, 0); // mode 0
      // Not in-frame, so writes should store $00 instead
      mapper.write(0x5c00, 0x42);

      // Verify by switching to mode 2 to read back
      mapper.write(0x5104, 2);
      assert.strictEqual(mapper.load(0x5c00), 0x00);
    });

    it("modes 0/1: writes actual value when in-frame", function () {
      mapper.write(0x5104, 0);

      // Set in-frame by clocking at scanline 20
      mockNes.ppu.scanline = 20;
      mockNes.ppu.f_bgVisibility = 1;
      mapper.clockIrqCounter();

      mapper.write(0x5c00, 0x42);

      // Verify by switching to mode 2 to read back
      mapper.write(0x5104, 2);
      assert.strictEqual(mapper.load(0x5c00), 0x42);
    });
  });

  describe("nametable mapping ($5105)", function () {
    it("maps all four nametable slots to CIRAM A", function () {
      // All slots = 0 (CIRAM A at $2000)
      mapper.write(0x5105, 0x00);

      let ppu = mockNes.ppu;
      assert.strictEqual(ppu.vramMirrorTable[0x2000], 0x2000);
      assert.strictEqual(ppu.vramMirrorTable[0x2400], 0x2000);
      assert.strictEqual(ppu.vramMirrorTable[0x2800], 0x2000);
      assert.strictEqual(ppu.vramMirrorTable[0x2c00], 0x2000);
    });

    it("maps nametables to different CIRAM pages", function () {
      // Slot 0=A, Slot 1=B, Slot 2=A, Slot 3=B → vertical mirroring
      // Binary: 01 00 01 00 → 0x44
      mapper.write(0x5105, 0x44);

      let ppu = mockNes.ppu;
      assert.strictEqual(ppu.vramMirrorTable[0x2000], 0x2000); // CIRAM A
      assert.strictEqual(ppu.vramMirrorTable[0x2400], 0x2400); // CIRAM B
      assert.strictEqual(ppu.vramMirrorTable[0x2800], 0x2000); // CIRAM A
      assert.strictEqual(ppu.vramMirrorTable[0x2c00], 0x2400); // CIRAM B
    });

    it("fill mode populates nametable with fill tile/attr", function () {
      mapper.write(0x5106, 0x5a); // fill tile
      mapper.write(0x5107, 0x02); // fill palette

      // Map slot 3 to fill mode (value 3)
      // Slot 0=A(0), Slot 1=A(0), Slot 2=A(0), Slot 3=Fill(3)
      // Binary: 11 00 00 00 → 0xC0
      mapper.write(0x5105, 0xc0);

      // The fill nametable is written at $2C00 in VRAM
      let ppu = mockNes.ppu;
      // First 960 bytes should be the fill tile
      assert.strictEqual(ppu.vramMem[0x2c00], 0x5a);
      assert.strictEqual(ppu.vramMem[0x2c00 + 959], 0x5a);
      // Attribute bytes (960-1023) should be the fill palette packed
      // Palette 2 = %10, packed = %10101010 = 0xAA
      assert.strictEqual(ppu.vramMem[0x2c00 + 960], 0xaa);
    });
  });

  describe("expansion audio registers", function () {
    it("$5015 controls pulse channel enable", function () {
      mapper.write(0x5015, 0x03); // enable both pulse channels
      assert.ok(mapper.pulse1.enabled);
      assert.ok(mapper.pulse2.enabled);

      mapper.write(0x5015, 0x00); // disable both
      assert.ok(!mapper.pulse1.enabled);
      assert.ok(!mapper.pulse2.enabled);
    });

    it("$5015 read reflects length counter status", function () {
      mapper.write(0x5015, 0x03); // enable both
      // Write to $5003 to set length counter on pulse 1
      mapper.write(0x5003, 0x08); // length counter load
      assert.ok(mapper.pulse1.lengthCounter > 0);

      let val = mapper.load(0x5015);
      assert.strictEqual(val & 0x01, 0x01, "pulse 1 length > 0");
    });

    it("$5011 sets PCM value (non-zero only)", function () {
      mapper.write(0x5011, 0x80);
      assert.strictEqual(mapper.pcmValue, 0x80);

      // Writing $00 should NOT change the value
      mapper.write(0x5011, 0x00);
      assert.strictEqual(mapper.pcmValue, 0x80);
    });
  });

  describe("register edge cases", function () {
    it("open bus for unmapped registers in $5000-$5BFF range", function () {
      mockNes.cpu.dataBus = 0x77;
      assert.strictEqual(mapper.load(0x5018), 0x77);
      assert.strictEqual(mapper.load(0x5300), 0x77);
    });

    it("$5100-$5104 are write-only (return open bus)", function () {
      mockNes.cpu.dataBus = 0x55;
      assert.strictEqual(mapper.load(0x5100), 0x55);
      assert.strictEqual(mapper.load(0x5101), 0x55);
      assert.strictEqual(mapper.load(0x5104), 0x55);
    });

    it("split screen registers store values", function () {
      mapper.write(0x5200, 0xd5); // enable, right side, tile 21
      assert.ok(mapper.splitEnabled);
      assert.ok(mapper.splitRight);
      assert.strictEqual(mapper.splitTile, 0x15);

      mapper.write(0x5201, 0x40); // scroll
      assert.strictEqual(mapper.splitScroll, 0x40);

      mapper.write(0x5202, 0x0a); // CHR page
      assert.strictEqual(mapper.splitPage, 0x0a);
    });
  });

  describe("save state (toJSON/fromJSON)", function () {
    it("round-trips all mapper state", function () {
      // Set up some interesting state
      mapper.write(0x5100, 2); // PRG mode 2
      mapper.write(0x5101, 1); // CHR mode 1
      mapper.write(0x5102, 0x02);
      mapper.write(0x5103, 0x01);
      mapper.write(0x5203, 42); // IRQ target
      mapper.write(0x5204, 0x80); // IRQ enable
      mapper.write(0x5205, 7);
      mapper.write(0x5206, 11);
      mapper.write(0x5106, 0xaa); // fill tile
      mapper.write(0x5107, 0x03); // fill attr

      // Write to ExRAM (mode 2)
      mapper.write(0x5104, 2);
      mapper.write(0x5c10, 0xbe);

      // Write to PRG RAM
      mapper.write(0x6100, 0xef);

      let json = mapper.toJSON();

      // Create a fresh mapper and restore
      let mapper2 = new Mappers[5](mockNes);
      mapper2.fromJSON(json);

      assert.strictEqual(mapper2.prgMode, 2);
      assert.strictEqual(mapper2.chrMode, 1);
      assert.strictEqual(mapper2.irqTarget, 42);
      assert.strictEqual(mapper2.irqEnabled, true);
      assert.strictEqual(mapper2.multA, 7);
      assert.strictEqual(mapper2.multB, 11);
      assert.strictEqual(mapper2.fillTile, 0xaa);
      assert.strictEqual(mapper2.fillAttr, 3);

      // Verify ExRAM survived
      assert.strictEqual(mapper2.load(0x5c10), 0xbe);

      // Verify PRG RAM survived
      assert.strictEqual(mapper2.load(0x6100), 0xef);

      // Verify multiplier still works after restore
      assert.strictEqual(mapper2.load(0x5205), (7 * 11) & 0xff);
    });
  });
});

// The MMC5 counts scanlines by watching the PPU's nametable fetches, not A12.
// JSNES clocks its counter at a fixed dot of each line (Mapper0.irqClockDot).
// See https://www.nesdev.org/wiki/MMC5#Scanline_Detection_and_Scanline_IRQ
describe("MMC5 scanline counter on a real NES", function () {
  it("isn't clocked by A12", function () {
    const nes = createIdleNes(5);
    nes.cpu.write(0x2001, 0x18);
    nes.frame();
    nes.cpu.write(0x2001, 0x00);
    catchUpPpu(nes);
    const before = nes.mmap.irqCounter;
    assert.notEqual(before, 0);

    const clocks = countClocks(nes);
    for (let i = 0; i < 4; i++) {
      setPpuAddress(nes, 0x0000);
      nes.cpu.read(0); // keep A12 low for long enough for an MMC3
      nes.cpu.read(0);
      setPpuAddress(nes, 0x1000);
    }
    assert.equal(clocks.count, 0);
    assert.equal(nes.mmap.irqCounter, before);
  });

  it("raises IRQs on the same cycles as with a PPU that's always in step", function () {
    // $5203 is the line to interrupt on, writing $80 to $5204 enables the
    // IRQ, and reading $5204 acknowledges it.
    function createRandomRom(seed) {
      const random = createRandom(seed);
      const { below, pick } = random;
      const reset = [
        ...setUpGraphics(),
        ...poke(0x5203, 1 + below(200)),
        ...poke(0x5204, 0x80),
        ...poke(0x2000, 0x88),
        CLI,
      ];
      return createTestRom({
        mapper: 5,
        reset: [
          ...reset,
          ...randomMainLoop(random, RESET_ADDRESS + reset.length),
        ],
        nmi: [
          ...poke(0x2005, below(256)),
          ...poke(0x2005, below(240)),
          ...poke(0x2001, 0x1e),
          ...poke(0x5203, 1 + below(200)),
          RTI,
        ],
        irq: [
          ...peek(0x5204),
          ...poke(0x2001, pick(0x1e, 0x3e, 0x18)),
          ...poke(0x5203, 1 + below(239)),
          RTI,
        ],
      });
    }

    for (let seed = 1; seed <= 10; seed++) {
      const rom = createRandomRom(seed);
      const nes = createTestNes(rom);
      const inStep = createTestNes(rom);
      keepPpuInStep(inStep);
      const irqs = assertSameRun(nes, inStep, 12, `seed ${seed}`);
      assert.ok(irqs > 0, `seed ${seed}: no IRQs`);
    }
  });
});
