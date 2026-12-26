// SPDX-License-Identifier: Apache-2.0
// The stream registers and the SRAM slices, each as four groups of block RAM with one read and one write port per clock.
//
// Clock 0 is the clock after which a command is registered here. A stream register read returns its banks on q in clock 4. A slice
// write takes its plane from q and is stored at the end of clock 6; a slice read samples at the end of clock 6, so it sees every
// write that was issued before it, and its data is on `slice` in clock 10. Stream register writes, on `wr`, are stored one clock
// after they are given.

module tang_store (
    input  logic              clk,
    input  logic              reset,
    // reads of a group of up to four streams: the vector unit's and the one all others share
    input  logic [1:0][3:0]   rd_banks,
    input  logic [1:0][14:0]  rd_group,
    // slice references: the plane's stream register bank and word, the slice and its word
    input  logic [3:0]        put,
    input  logic [3:0][1:0]   put_bank,
    input  logic [3:0][9:0]   put_from,
    input  logic [3:0][2:0]   at_slice,
    input  logic [3:0][7:0]   at_word,
    output logic [3:0][255:0] q,
    output logic [3:0][255:0] slice,
    input  logic [3:0]        wr,
    input  logic [3:0][9:0]   wr_word,
    input  logic [3:0][255:0] wr_data
);
`include "tang.svh"
    logic [1:0][3:0] rd_banks1;
    logic [1:0][14:0] rd_group1;
    logic [3:0] put1;
    logic [3:0][1:0] put_bank1;
    logic [3:0][9:0] put_from1;
    always_ff @(posedge clk) begin
        rd_banks1 <= rd_banks;
        rd_group1 <= rd_group;
        put1 <= put;
        put_bank1 <= put_bank;
        put_from1 <= put_from;
    end

    for (genvar b = 0; b < 4; b++) begin : g_bank
        (* ram_style = "block", syn_ramstyle = "block_ram", no_rw_check *) logic [255:0] mem[1024];
        logic [9:0] ra, ra2;
        logic [255:0] r;
        always_comb begin
            ra = (rd_banks1[0][b] ? word(2'(b), rd_group1[0]) : 10'd0) | (rd_banks1[1][b] ? word(2'(b), rd_group1[1]) : 10'd0);
            for (int g = 0; g < 4; g++) if (put1[g] & put_bank1[g] == 2'(b)) ra = ra | put_from1[g];
        end
        always_ff @(posedge clk) begin
            ra2 <= ra;
            r <= mem[ra2];
            q[b] <= r;
            if (wr[b]) mem[wr_word[b]] <= wr_data[b];
        end
`ifdef VERILATOR
        // the memory does not say what a read returns in the clock in which the word is written, so programs must not get here
        logic reads;
        always_ff @(posedge clk) begin
            reads <= rd_banks1[0][b] | rd_banks1[1][b];
            for (int g = 0; g < 4; g++) if (put1[g] & put_bank1[g] == 2'(b)) reads <= 1'b1;
            if (reads & wr[b] & wr_word[b] == ra2) $fatal(1, "stream register word %0d of bank %0d is read and written in one clock", ra2, b);
        end
`endif
    end

    logic [3:0][2:0][255:0] pairs;                                           // what the slices' memories read
    for (genvar g = 0; g < 4; g++) begin : g_group
        logic put4, put6;
        logic [1:0] bank4;
        logic [10:0] at6;                                                    // {pair of slices, slice of the pair, word}
        delay #(.W(3), .N(4)) u_put (.clk, .d({put[g] & !reset, put_bank[g]}), .q({put4, bank4}));
        delay #(.W(11), .N(6)) u_at (.clk, .d({at_slice[g], at_word[g]}), .q(at6));
        logic [255:0] d4, d5, d6, s8;
        mux4 #(.W(256)) u_plane (.x(q), .s(bank4), .y(d4));
        always_ff @(posedge clk) begin
            d5 <= d4;
            d6 <= d5;
        end
        delay #(.W(1), .N(2)) u_put6 (.clk, .d(put4), .q(put6));
        for (genvar p = 0; p < 3; p++) begin : g_pair
            (* ram_style = "block", syn_ramstyle = "block_ram", no_rw_check *) logic [255:0] mem[512] /* verilator public_flat_rd */;
            logic [255:0] r;
            always_ff @(posedge clk) begin
                if (put6 & at6[10:9] == 2'(p)) mem[at6[8:0]] <= d6;
                else r <= mem[at6[8:0]];
                pairs[g][p] <= r;
            end
        end
        logic [1:0] pair8;
        logic [255:0] s9;
        delay #(.W(2), .N(2)) u_pair (.clk, .d(at6[10:9]), .q(pair8));
        mux4 #(.W(256)) u_slice (.x({pairs[g][2], pairs[g]}), .s(pair8), .y(s8));
        always_ff @(posedge clk) begin
            s9 <= s8;
            slice[g] <= s9;
        end
    end
endmodule
