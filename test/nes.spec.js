import assert from "node:assert/strict";
import { describe, it, before, mock } from "node:test";
import fs from "fs";
import Controller from "../src/controller.js";
import NES from "../src/nes.js";
import { runStatusRom } from "./helpers/test-rom-runner.js";

describe("NES", function () {
  it("can be initialized", function () {
    let nes = new NES();
  });

  it("loads a ROM and runs a frame", function () {
    let onFrame = mock.fn();
    let nes = new NES({ onFrame: onFrame });
    let data = fs.readFileSync("roms/croom/croom.nes");
    nes.loadROM(data.toString("binary"));
    nes.frame();
    assert.strictEqual(onFrame.mock.callCount(), 1);
    assert.ok(onFrame.mock.calls[0].arguments[0] instanceof Uint32Array);
    assert.strictEqual(onFrame.mock.calls[0].arguments[0].length, 256 * 240);
  });

  it("generates the correct frame buffer", function () {
    let onFrame = mock.fn();
    let nes = new NES({ onFrame: onFrame });
    let data = fs.readFileSync("roms/croom/croom.nes");
    nes.loadROM(data.toString("binary"));
    // Check the first index of a white pixel on the first 6 frames of
    // output. Croom only uses 2 colors on the initial screen which makes
    // it easy to detect. Comparing full snapshots of each frame takes too
    // long. (On frame 3 the game is loading its palette with rendering
    // disabled, so the backdrop color changes partway down the screen.)
    let expectedIndexes = [-1, -1, 41224, 2056, 4104, 4104];
    for (let i = 0; i < 6; i++) {
      nes.frame();
      let lastCall = onFrame.mock.calls[onFrame.mock.calls.length - 1];
      assert.strictEqual(
        lastCall.arguments[0].indexOf(0xffffff),
        expectedIndexes[i],
      );
    }
  });

  it("loads a ROM from a Uint8Array and runs a frame", function () {
    let onFrame = mock.fn();
    let nes = new NES({ onFrame: onFrame });
    let data = fs.readFileSync("roms/croom/croom.nes");
    nes.loadROM(new Uint8Array(data));
    nes.frame();
    assert.strictEqual(onFrame.mock.callCount(), 1);
    assert.ok(onFrame.mock.calls[0].arguments[0] instanceof Uint32Array);
    assert.strictEqual(onFrame.mock.calls[0].arguments[0].length, 256 * 240);
  });

  it("produces the same frame buffer from Uint8Array and string", function () {
    let stringFrames = [];
    let nes1 = new NES({ onFrame: (buf) => stringFrames.push(buf.slice()) });
    let data = fs.readFileSync("roms/croom/croom.nes");
    nes1.loadROM(data.toString("binary"));
    for (let i = 0; i < 6; i++) nes1.frame();

    let uint8Frames = [];
    let nes2 = new NES({ onFrame: (buf) => uint8Frames.push(buf.slice()) });
    nes2.loadROM(new Uint8Array(data));
    for (let i = 0; i < 6; i++) nes2.frame();

    assert.strictEqual(stringFrames.length, uint8Frames.length);
    for (let i = 0; i < stringFrames.length; i++) {
      assert.deepStrictEqual(stringFrames[i], uint8Frames[i]);
    }
  });

  describe("#loadROM()", function () {
    it("throws an error given an invalid ROM string", function () {
      let nes = new NES();
      assert.throws(
        function () {
          nes.loadROM("foo");
        },
        { message: "Not a valid NES ROM." },
      );
    });

    it("throws an error given an invalid ROM Uint8Array", function () {
      let nes = new NES();
      assert.throws(
        function () {
          nes.loadROM(new Uint8Array([0x66, 0x6f, 0x6f]));
        },
        { message: "Not a valid NES ROM." },
      );
    });

    it("keeps the current cartridge if the new ROM is invalid", function () {
      let data = fs.readFileSync("roms/croom/croom.nes").toString("binary");
      let nes = new NES();
      nes.loadROM(data);
      assert.throws(() => nes.loadROM("foo"), {
        message: "Not a valid NES ROM.",
      });
      // reset() power-cycles whatever cartridge is inserted, so it must still
      // be the old one rather than the ROM that failed to parse.
      nes.reset();
      for (let i = 0; i < 10; i++) nes.frame();
    });
  });

  describe("#reset()", function () {
    // Runs `count` frames and returns a copy of each frame buffer.
    function runFrames(nes, frames, count) {
      frames.length = 0;
      for (let i = 0; i < count; i++) nes.frame();
      return frames.slice();
    }

    it("does nothing harmful when no ROM is loaded", function () {
      let nes = new NES();
      nes.reset();
      assert.strictEqual(nes.mmap, null);
      nes.frame();
    });

    // reset() is a power cycle: it should be indistinguishable from loading
    // the same ROM again into a fresh emulator. lj65 is a good test because
    // it uses the reset vector and starts drawing straight away; before this
    // was fixed, reset() left cpu.mem empty and the CPU ran into zeros
    // (BRK) and then an invalid opcode.
    it("power-cycles the cartridge, producing the same frames as loadROM()", function () {
      let data = fs.readFileSync("roms/lj65/lj65.nes").toString("binary");

      let frames = [];
      let nes = new NES({ onFrame: (buf) => frames.push(buf.slice()) });
      nes.loadROM(data);
      // Play for a while so there's plenty of state to throw away.
      runFrames(nes, frames, 100);
      nes.reset();
      let afterReset = runFrames(nes, frames, 60);

      let freshFrames = [];
      let fresh = new NES({ onFrame: (buf) => freshFrames.push(buf.slice()) });
      fresh.loadROM(data);
      let afterLoad = runFrames(fresh, freshFrames, 60);

      // Make sure the comparison means something: the game has drawn
      // something other than a single flat colour.
      let last = afterLoad[afterLoad.length - 1];
      assert.ok(last.some((pixel) => pixel !== last[0]));

      assert.strictEqual(afterReset.length, afterLoad.length);
      for (let i = 0; i < afterLoad.length; i++) {
        assert.deepStrictEqual(afterReset[i], afterLoad[i], `frame ${i}`);
      }
    });

    it("recovers a crashed emulator", function () {
      let data = fs.readFileSync("roms/croom/croom.nes").toString("binary");
      let nes = new NES();
      nes.loadROM(data);
      nes.frame();
      // Simulate a crash partway through a game.
      nes.crashed = true;
      assert.throws(() => nes.frame(), /crashed/);
      nes.reset();
      assert.strictEqual(nes.crashed, false);
      for (let i = 0; i < 10; i++) nes.frame();
    });

    it("keeps Game Genie codes active", function () {
      let data = fs.readFileSync("roms/croom/croom.nes").toString("binary");
      let nes = new NES();
      nes.loadROM(data);
      nes.gameGenie.addPatch(0x8000, 0x00);
      nes.reset();
      assert.strictEqual(nes.cpu._gameGenieActive, true);
      assert.strictEqual(nes.cpu.directPrgReads, false);
    });
  });

  // The reset button restarts the program but keeps memory, unlike reset(),
  // which is a power cycle. The hardware test ROMs that ask for the button
  // to be pressed (apu_reset and cpu_reset, see nes-test-roms-*.spec.js)
  // check it from the game's side; these tests cover what they don't.
  describe("#resetButton()", function () {
    const RESET_ADDRESS = 0xc000; // where makeROM()'s reset vector points
    const INVALID_OPCODE_ADDRESS = 0xc003;

    // Builds an iNES ROM that does nothing: it loops on a single JMP. There
    // is no CHR-ROM, so the cartridge has CHR RAM. Every 16KB PRG bank is
    // filled with its own number, to tell which one is switched in.
    function makeROM({ mapper = 0, banks = 1 } = {}) {
      let header = [0x4e, 0x45, 0x53, 0x1a, banks, 0, mapper << 4];
      let rom = new Uint8Array(16 + banks * 0x4000);
      rom.set(header);
      for (let bank = 0; bank < banks; bank++) {
        let start = 16 + bank * 0x4000;
        rom.fill(bank, start, start + 0x4000);
      }
      // The last bank is the one at $C000-$FFFF.
      let last = 16 + (banks - 1) * 0x4000;
      // JMP $C000, then an invalid opcode that the program never reaches.
      rom.set([0x4c, 0x00, 0xc0, 0x02], last);
      // The reset vector, $FFFC.
      rom.set([RESET_ADDRESS & 0xff, RESET_ADDRESS >> 8], last + 0x3ffc);
      return rom;
    }

    function loadNES(romOptions) {
      let nes = new NES();
      nes.loadROM(makeROM(romOptions));
      nes.frame();
      return nes;
    }

    // Presses reset and runs the CPU's reset sequence, but none of the
    // program. Returns how many cycles the sequence took.
    function pressReset(nes) {
      nes.resetButton();
      return nes.cpu.emulate();
    }

    it("does nothing when no ROM is loaded", function () {
      let nes = new NES();
      nes.resetButton();
      assert.strictEqual(nes.mmap, null);
      nes.frame();
    });

    it("keeps RAM and registers, and restarts from the reset vector", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      cpu.mem[0x0010] = 0x5a;
      cpu.REG_ACC = 0x12;
      cpu.REG_X = 0x34;
      cpu.REG_Y = 0x56;
      cpu.REG_SP = 0xf0;
      cpu.REG_PC = 0xc100;
      cpu.F_CARRY = 1;
      cpu.F_ZERO = 0; // (0 means that the Z flag is set)
      cpu.F_DECIMAL = 1;
      cpu.F_OVERFLOW = 1;
      cpu.F_SIGN = 1;
      cpu.F_INTERRUPT = 0;
      let ram = cpu.mem.slice(0, 0x800);

      pressReset(nes);

      assert.strictEqual(cpu.REG_ACC, 0x12);
      assert.strictEqual(cpu.REG_X, 0x34);
      assert.strictEqual(cpu.REG_Y, 0x56);
      assert.strictEqual(cpu.F_CARRY, 1);
      assert.strictEqual(cpu.F_ZERO, 0);
      assert.strictEqual(cpu.F_DECIMAL, 1);
      assert.strictEqual(cpu.F_OVERFLOW, 1);
      assert.strictEqual(cpu.F_SIGN, 1);
      assert.strictEqual(cpu.F_INTERRUPT, 1);
      assert.strictEqual(cpu.REG_PC, RESET_ADDRESS);
      // SP moves as if three bytes had been pushed, but nothing is written:
      // all of RAM, which includes the stack, is unchanged.
      assert.strictEqual(cpu.REG_SP, 0xed);
      assert.deepStrictEqual(cpu.mem.slice(0, 0x800), ram);
    });

    it("drops pending interrupts and OAM DMA", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      cpu.requestIrq(cpu.IRQ_NORMAL);
      cpu.requestIrq(cpu.IRQ_NMI);
      cpu.write(0x4014, 0x02);

      // An OAM DMA would add over 500 cycles.
      assert.strictEqual(pressReset(nes), 7);
      assert.strictEqual(cpu.irqRequested, false);
      // The program's JMP runs next, without an interrupt after it.
      assert.strictEqual(cpu.emulate(), 3);
      assert.strictEqual(cpu.emulate(), 3);
      assert.strictEqual(cpu.REG_PC, RESET_ADDRESS);
    });

    it("keeps cartridge RAM and the selected PRG bank", function () {
      let nes = loadNES({ mapper: 2, banks: 4 });
      assert.strictEqual(nes.cpu.read(0x8000), 0);
      nes.cpu.write(0x8000, 2);
      nes.cpu.write(0x6000, 0x77);
      nes.cpu.write(0x7fff, 0x88);

      pressReset(nes);

      assert.strictEqual(nes.cpu.read(0x8000), 2);
      assert.strictEqual(nes.cpu.read(0x6000), 0x77);
      assert.strictEqual(nes.cpu.read(0x7fff), 0x88);
    });

    it("keeps CHR RAM, Game Genie codes and held buttons", function () {
      let nes = loadNES({ mapper: 2, banks: 4 });
      // Write to CHR RAM at $0123 through the PPU's registers.
      nes.cpu.write(0x2006, 0x01);
      nes.cpu.write(0x2006, 0x23);
      nes.cpu.write(0x2007, 0xa5);
      // (Game Genie addresses are relative to $8000.)
      nes.gameGenie.addPatch(0x0000, 0xab);
      nes.buttonDown(1, Controller.BUTTON_A);

      pressReset(nes);

      assert.strictEqual(nes.ppu.vramMem[0x0123], 0xa5);
      assert.strictEqual(nes.cpu.read(0x8000), 0xab);
      // Latch the controller's buttons, then read the first one, which is A.
      nes.cpu.write(0x4016, 1);
      nes.cpu.write(0x4016, 0);
      assert.strictEqual(nes.cpu.read(0x4016) & 1, 1);
    });

    it("stops a DMC sample, even with a fetch pending", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      let fetch = mock.method(nes.papu.dmc, "dmaComplete");
      cpu.write(0x4010, 0x4f); // loop, fastest rate
      cpu.write(0x4012, 0x00);
      cpu.write(0x4013, 0x01);
      cpu.write(0x4015, 0x10);
      nes.frame();
      assert.ok(fetch.mock.callCount() > 0);
      assert.strictEqual(cpu.read(0x4015) & 0x10, 0x10);
      // Stop at a point where the DMC has asked for a byte but hasn't got
      // it yet.
      for (let i = 0; i < 10000 && !cpu.dmcDmaRunning; i++) cpu.emulate();
      assert.strictEqual(cpu.dmcDmaRunning, true);

      fetch.mock.resetCalls();
      pressReset(nes);
      assert.strictEqual(cpu.read(0x4015) & 0x10, 0);
      nes.frame();
      nes.frame();
      assert.strictEqual(fetch.mock.callCount(), 0);
    });

    it("recovers from a crash", function () {
      let nes = loadNES();
      nes.cpu.REG_PC = INVALID_OPCODE_ADDRESS;
      assert.throws(() => nes.frame(), /invalid opcode/);
      assert.strictEqual(nes.crashed, true);

      nes.resetButton();
      assert.strictEqual(nes.crashed, false);
      let cycles = nes.cpu.cycles;
      nes.frame();
      nes.frame();
      assert.ok(nes.cpu.cycles > cycles + 29000);
    });

    it("silences the channels and stays in 5-step mode", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      cpu.write(0x4017, 0x80);
      cpu.write(0x4015, 0x0f);
      // Start all four length counters.
      for (let address of [0x4003, 0x4007, 0x400b, 0x400f]) {
        cpu.write(address, 0x08);
      }
      assert.strictEqual(cpu.read(0x4015) & 0x0f, 0x0f);

      pressReset(nes);

      assert.strictEqual(cpu.read(0x4015) & 0x1f, 0);
      assert.strictEqual(nes.papu.countSequence, 1);
      // Only 4-step mode sets the frame interrupt flag. Two video frames are
      // longer than a whole sequence in either mode.
      nes.frame();
      nes.frame();
      assert.strictEqual(cpu.read(0x4015) & 0x40, 0);
    });

    it("clears the frame IRQ, and restarts the 4-step sequence", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      nes.frame();
      // The program never writes $4017, and frame IRQs are on by default.
      assert.strictEqual(nes.papu.frameIrqActive, true);
      assert.strictEqual(cpu.irqRequested, true);

      nes.resetButton();
      let start = cpu.cycles;
      cpu.emulate();
      assert.strictEqual(cpu.read(0x4015) & 0x40, 0);
      assert.strictEqual(cpu.irqRequested, false);

      while (!nes.papu.frameIrqActive && cpu.cycles < start + 40000) {
        cpu.emulate();
      }
      // The flag is set 29828 cycles into the sequence; we notice at the end
      // of the 3-cycle JMP during which that happens.
      let elapsed = cpu.cycles - start;
      assert.ok(elapsed >= 29828 && elapsed <= 29830, `${elapsed} cycles`);
      assert.strictEqual(cpu.read(0x4015) & 0x40, 0x40);
    });

    // On hardware, the last $4017 value is written again 9-12 cycles before
    // the first instruction. This test ROM measures that delay and prints
    // it, but passes with values outside that range too.
    it("restarts the frame counter 9-12 cycles before the program", function () {
      let result = runStatusRom("roms/nes-test-roms/apu_reset/4017_timing.nes");
      assert.strictEqual(result.status, 0, result.text);
      let match = result.text.match(
        /Delay after effective \$4017 write: (\d+)/,
      );
      assert.ok(match, result.text);
      let delay = Number(match[1]);
      assert.ok(delay >= 9 && delay <= 12, `delay is ${delay}`);
    });

    it("clears the PPU's registers but not video memory", function () {
      let nes = loadNES();
      let cpu = nes.cpu;
      let ppu = nes.ppu;
      // A nametable byte at $2005 and a palette entry at $3F01.
      cpu.write(0x2006, 0x20);
      cpu.write(0x2006, 0x05);
      cpu.write(0x2007, 0x42);
      cpu.write(0x2006, 0x3f);
      cpu.write(0x2006, 0x01);
      cpu.write(0x2007, 0x16);
      // Fill the $2007 read buffer from $2005.
      cpu.write(0x2006, 0x20);
      cpu.write(0x2006, 0x05);
      cpu.read(0x2007);
      cpu.write(0x2001, 0xfe);
      // The frame has just ended, so the VBlank flag is set and turning on
      // NMIs asks for one straight away.
      cpu.write(0x2000, 0xbf);
      // Only the first of the two scroll writes: the toggle is left on.
      cpu.write(0x2005, 0x7d);
      assert.strictEqual(ppu.nmiOutput, true);
      assert.strictEqual(ppu.vramBufferedReadValue, 0x42);
      assert.notStrictEqual(ppu.vramTmpAddress, 0);
      assert.strictEqual(ppu.fineX, 5);
      assert.strictEqual(ppu.firstWrite, false);
      assert.strictEqual(ppu.oddFrame, true);
      let vram = ppu.vramMem.slice();
      let v = ppu.vramAddress;

      nes.resetButton();

      // PPUCTRL
      assert.strictEqual(ppu.f_nmiOnVblank, 0);
      assert.strictEqual(ppu.f_spriteSize, 0);
      assert.strictEqual(ppu.f_bgPatternTable, 0);
      assert.strictEqual(ppu.f_spPatternTable, 0);
      assert.strictEqual(ppu.f_addrInc, 0);
      assert.strictEqual(ppu.f_nTblAddress, 0);
      assert.strictEqual(ppu.nmiOutput, false);
      // PPUMASK
      assert.strictEqual(ppu.f_color, 0);
      assert.strictEqual(ppu.f_spVisibility, 0);
      assert.strictEqual(ppu.f_bgVisibility, 0);
      assert.strictEqual(ppu.f_spClipping, 0);
      assert.strictEqual(ppu.f_bgClipping, 0);
      assert.strictEqual(ppu.f_dispType, 0);
      // Scroll position, write toggle, read buffer and odd frame flag
      assert.strictEqual(ppu.vramTmpAddress, 0);
      assert.strictEqual(ppu.fineX, 0);
      assert.strictEqual(ppu.firstWrite, true);
      assert.strictEqual(ppu.vramBufferedReadValue, 0);
      assert.strictEqual(ppu.oddFrame, false);
      // Kept: the current VRAM address, nametables and palette.
      assert.strictEqual(ppu.vramAddress, v);
      assert.strictEqual(ppu.vramMem[0x2005], 0x42);
      assert.strictEqual(ppu.vramMem[0x3f01], 0x16);
      assert.deepStrictEqual(ppu.vramMem, vram);

      // The NMI doesn't happen, and rendering stays off.
      nes.frame();
      assert.strictEqual(cpu.REG_PC, RESET_ADDRESS);
      assert.strictEqual(ppu.renderingOn, false);
    });

    it("can be followed by a save state", function () {
      let data = fs.readFileSync("roms/lj65/lj65.nes").toString("binary");
      let copyState = (nes) => JSON.parse(JSON.stringify(nes.toJSON()));
      let frames = [];
      let nes = new NES({ onFrame: (buf) => frames.push(buf.slice()) });
      nes.loadROM(data);
      for (let i = 0; i < 100; i++) nes.frame();
      nes.resetButton();
      let state = copyState(nes);

      let restoredFrames = [];
      let restored = new NES({
        onFrame: (buf) => restoredFrames.push(buf.slice()),
      });
      restored.loadROM(data);
      restored.fromJSON(state);

      frames.length = 0;
      for (let i = 0; i < 60; i++) {
        nes.frame();
        restored.frame();
      }
      assert.strictEqual(frames.length, 60);
      assert.strictEqual(restoredFrames.length, 60);
      for (let i = 0; i < frames.length; i++) {
        assert.deepStrictEqual(restoredFrames[i], frames[i], `frame ${i}`);
      }
      // The screen hardly changes in these frames, so compare everything
      // else too.
      assert.deepStrictEqual(copyState(restored), copyState(nes));
    });
  });

  describe("#frame() with invalid opcode", function () {
    // Build a minimal iNES ROM (mapper 0, 1 PRG bank, 0 CHR banks)
    // filled with 0x02 (an invalid opcode) so the CPU crashes immediately.
    function makeInvalidOpcodeROM() {
      let header =
        "NES\x1a" + // magic
        "\x01" + // 1 PRG-ROM bank (16KB)
        "\x00" + // 0 CHR-ROM banks
        "\x00" + // flags 6: mapper 0, horizontal mirroring
        "\x00" + // flags 7
        "\x00\x00\x00\x00\x00\x00\x00\x00"; // padding
      let prg = new Array(16384);
      // Fill with invalid opcode 0x02
      for (let i = 0; i < 16384; i++) {
        prg[i] = 0x02;
      }
      // Set reset vector at 0xFFFC-0xFFFD to point to 0xC000
      prg[0x3ffc] = 0x00; // low byte
      prg[0x3ffd] = 0xc0; // high byte
      let prgStr = "";
      for (let j = 0; j < 16384; j++) {
        prgStr += String.fromCharCode(prg[j]);
      }
      return header + prgStr;
    }

    it("throws an error on invalid opcode instead of looping infinitely", function () {
      let nes = new NES();
      nes.loadROM(makeInvalidOpcodeROM());
      assert.throws(function () {
        nes.frame();
      }, /invalid opcode/);
    });

    it("marks NES as crashed and subsequent frame() throws", function () {
      let nes = new NES();
      nes.loadROM(makeInvalidOpcodeROM());
      assert.throws(function () {
        nes.frame();
      }, /invalid opcode/);
      assert.strictEqual(nes.crashed, true);
      // Subsequent calls to frame() should also throw
      assert.throws(function () {
        nes.frame();
      }, /crashed/);
    });

    it("can be reset after crashing", function () {
      let onFrame = mock.fn();
      let nes = new NES({ onFrame: onFrame });
      nes.loadROM(makeInvalidOpcodeROM());
      assert.throws(function () {
        nes.frame();
      }, /invalid opcode/);
      assert.strictEqual(nes.crashed, true);
      // After reset, crashed flag is cleared
      nes.reset();
      assert.strictEqual(nes.crashed, false);
    });
  });

  it("serializes CPU dataBus and controller state", function () {
    let nes = new NES();
    let data = fs.readFileSync("roms/croom/croom.nes");
    nes.loadROM(data.toString("binary"));

    nes.cpu.dataBus = 0xab;
    nes.controllers[1].buttonDown(0);
    nes.controllers[1].buttonDown(8);
    nes.controllers[1].clock();
    nes.controllers[2].buttonDown(1);

    let state = nes.toJSON();

    let restored = new NES();
    restored.loadROM(data.toString("binary"));
    restored.fromJSON(state);

    assert.strictEqual(restored.cpu.dataBus, 0xab);
    assert.deepStrictEqual(
      restored.controllers[1].state,
      nes.controllers[1].state,
    );
    assert.strictEqual(restored.controllers[1].turboA, true);
    assert.strictEqual(restored.controllers[2].state[1], 0x41);
  });

  describe("#fromJSON()", function () {
    it("restores a saved state", function () {
      let data = fs.readFileSync("roms/croom/croom.nes").toString("binary");
      let nes = new NES();
      nes.loadROM(data);
      for (let i = 0; i < 10; i++) nes.frame();
      let state = JSON.parse(JSON.stringify(nes.toJSON()));
      let nes2 = new NES();
      nes2.loadROM(data);
      nes2.fromJSON(state);
      assert.strictEqual(nes2.cpu.REG_PC, nes.cpu.REG_PC);
      assert.strictEqual(nes2.cpu.cycles, nes.cpu.cycles);
      nes2.frame();
    });

    // fromJSON() power-cycles via reset() and then overwrites the fresh
    // state, so the restored emulator must carry on exactly where the saved
    // one left off.
    it("continues with the same frames as the saved emulator", function () {
      let data = fs.readFileSync("roms/lj65/lj65.nes").toString("binary");
      let frames = [];
      let nes = new NES({ onFrame: (buf) => frames.push(buf.slice()) });
      nes.loadROM(data);
      for (let i = 0; i < 60; i++) nes.frame();
      let state = JSON.parse(JSON.stringify(nes.toJSON()));
      frames.length = 0;
      for (let i = 0; i < 30; i++) nes.frame();

      let restoredFrames = [];
      let nes2 = new NES({
        onFrame: (buf) => restoredFrames.push(buf.slice()),
      });
      nes2.loadROM(data);
      for (let i = 0; i < 10; i++) nes2.frame();
      nes2.fromJSON(state);
      restoredFrames.length = 0;
      for (let i = 0; i < 30; i++) nes2.frame();

      // The fast PRG read path is set up again for the restored mapper.
      assert.strictEqual(nes2.cpu.directPrgReads, true);
      for (let i = 0; i < frames.length; i++) {
        assert.deepStrictEqual(restoredFrames[i], frames[i], `frame ${i}`);
      }
    });

    it("rejects states from incompatible versions", function () {
      let data = fs.readFileSync("roms/croom/croom.nes").toString("binary");
      let nes = new NES();
      nes.loadROM(data);
      let state = nes.toJSON();
      delete state.version;
      assert.throws(() => nes.fromJSON(state), /incompatible version/);
    });
  });

  describe("#getFPS()", function () {
    let nes = new NES();
    before(function () {
      let data = fs.readFileSync("roms/croom/croom.nes");
      nes.loadROM(data.toString("binary"));
    });

    it("returns an FPS count when frames have been run", function () {
      assert.strictEqual(nes.getFPS(), null);
      nes.frame();
      nes.frame();
      let fps = nes.getFPS();
      assert.strictEqual(typeof fps, "number");
      assert.ok(fps > 0);
    });
  });
});
