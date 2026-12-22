"""One real test and one skipped case exercise the runner's success counts."""
import cocotb
from cocotb.triggers import Timer


@cocotb.test()
async def synchronous_reset(dut):
    dut.clk.value = 0
    dut.rst.value = 1
    dut.d.value = 1
    await Timer(1, unit="ns")
    dut.clk.value = 1
    await Timer(1, unit="ns")
    assert dut.q.value == 0


@cocotb.test(skip=True)
async def intentionally_skipped(dut):
    raise AssertionError("Skipped tests must not execute")
