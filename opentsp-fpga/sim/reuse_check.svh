// SPDX-License-Identifier: Apache-2.0
// Part of tang_core in the core's simulator. A result is stored a fixed number of clocks after its instruction starts, which may be
// long before its commit cycle, and any cycle may be stretched while the machine waits for the host. A program must therefore not
// start an instruction whose result replaces a stream word before the old value has had its last reader, or the outcome depends on
// timing. This stops the simulation at the first such pair, whether or not the values were at risk in this run.

/* verilator lint_off BLKSEQ */
int cycle_now;
int dispatched[8192], commits[8192], last_read[8192];                        // per word: {row, stream, diagonal}
localparam int LATE = 13;                                                    // cycles by which an install may read late

function automatic int word_of(input logic [14:0] g, input int k);
    word_of = {19'd0, g[14], g[13:9] + 5'(k), g[8:3]};
endfunction
task automatic reads(input logic [14:0] g, input int late);
    for (int k = 0; k < int'(g[2:0]); k++) begin
        int w;
        w = word_of(g, k);
        if (commits[w] >= cycle_now & dispatched[w] <= cycle_now)
            $fatal(1, "cycle %0d reads word %0x, whose next value was dispatched in cycle %0d", cycle_now, w, dispatched[w]);
        if (cycle_now + late > last_read[w]) last_read[w] = cycle_now + late;
    end
endtask
task automatic writes(input logic [14:0] g, input int latency);
    for (int k = 0; k < int'(g[2:0]); k++) begin
        int w;
        w = word_of(g, k);
        if (last_read[w] >= cycle_now)
            $fatal(1, "cycle %0d replaces word %0x, which is read until cycle %0d", cycle_now, w, last_read[w]);
        dispatched[w] = cycle_now;
        commits[w] = cycle_now + latency;
    end
endtask
// the stream that a slice's {row, stream, diagonal / 4} in a bank belongs to
function automatic logic [14:0] single(input logic [9:0] from, input logic [1:0] b);
    single = {from, b - from[5:4], 3'd1};
endfunction

always_ff @(posedge clk)
    if (restart) begin
        cycle_now <= 0;
        for (int i = 0; i < 8192; i++) begin
            dispatched[i] = -1;
            commits[i] = -1;
            last_read[i] = -1;
        end
    end else if (running) begin
        if (cycle_end) cycle_now <= cycle_now + 1;
        for (int g = 0; g < 4; g++) begin
            if (m_put[g]) reads(single(m_from[g], m_bank[g]), 0);
            if (m_get[g]) writes(single(m_from[g], m_bank[g]), D_MEM);
        end
        if (v_start) begin
            reads(va, 0);
            reads(vb, 0);
            reads(vm, 0);
            writes(vd, v_kind == FUNC ? D_FUNC : D_VXM);
        end
        if (iw_push) for (int j = 0; j < 8; j++) reads({us[14], us[13:9] + 5'(2 * j), us[8:0]}, LATE);
        if ((pick_u | pick_v | pick_c) & x_go) reads(x_group, 0);
        if (second_waits | second_now) reads(second_group, 0);
        if (x_go & x_writes) writes(ud, u_op == 2 ? D_SXM : D_CROSS);
        if (acc_push) writes(ud, D_ACC);
        if (rx_go) writes(cg, D_C2C);
    end
/* verilator lint_on BLKSEQ */
