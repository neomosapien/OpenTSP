// SPDX-License-Identifier: Apache-2.0
// Block RAM whose data comes two clocks after the address, the second one in the block's own output register. With GOWIN the
// primitives are instantiated, because the open-source mapper builds that register from logic cells.

// One write and one read port. A read of the word that is written in the same clock returns nothing defined.
module ram_sdp #(
    parameter int W = 256,
    parameter int A = 9                                  // at most 9: blocks of 512 x 36; 10: 1024 x 18
) (
    input  logic         clk,
    input  logic         we,
    input  logic [A-1:0] wa,
    input  logic [W-1:0] d,
    input  logic [A-1:0] ra,
    output logic [W-1:0] q
);
`ifdef GOWIN
    localparam int B = A > 9 ? 18 : 36, N = (W + B - 1) / B;
    logic [N*B-1:0] wide_d, wide_q;
    logic [9:0] wa10, ra10;
    assign wide_d = (N * B)'(d);
    assign q = wide_q[W-1:0];
    assign wa10 = A > 9 ? 10'(wa) : {9'(wa), 1'b0};
    assign ra10 = A > 9 ? 10'(ra) : {9'(ra), 1'b0};
    for (genvar i = 0; i < N; i++) begin : g_part
        logic [35:0] o;
        SDPX9B #(.READ_MODE(1'b1), .BIT_WIDTH_0(B), .BIT_WIDTH_1(B), .BLK_SEL_0(3'b000), .BLK_SEL_1(3'b000), .RESET_MODE("SYNC"))
            u (.BLKSELA(3'b000), .BLKSELB(3'b000), .CLKA(clk), .CEA(we), .ADA({wa10, B == 36 ? 4'b1111 : 4'b0011}), .DI(36'(wide_d[B*i+:B])),
               .CLKB(clk), .CEB(1'b1), .RESET(1'b0), .OCE(1'b1), .ADB({ra10, 4'b0000}), .DO(o));
        assign wide_q[B*i+:B] = o[B-1:0];
    end
`else
    logic [W-1:0] mem[1 << A];
    logic [W-1:0] r;
    always_ff @(posedge clk) begin
        if (we) mem[wa] <= d;
        r <= mem[ra];
        q <= r;
    end
`endif
endmodule

// 512 words with one port, which writes or reads. A write leaves what the last read has found.
module ram_sp #(
    parameter int W = 256
) (
    input  logic         clk,
    input  logic         we,
    input  logic [8:0]   a,
    input  logic [W-1:0] d,
    output logic [W-1:0] q
);
`ifdef GOWIN
    localparam int N = (W + 35) / 36;
    logic [N*36-1:0] wide_d, wide_q;
    assign wide_d = (N * 36)'(d);
    assign q = wide_q[W-1:0];
    for (genvar i = 0; i < N; i++) begin : g_part
        SPX9 #(.READ_MODE(1'b1), .WRITE_MODE(2'b00), .BIT_WIDTH(36), .BLK_SEL(3'b000), .RESET_MODE("SYNC"))
            u (.BLKSEL(3'b000), .CLK(clk), .CE(1'b1), .WRE(we), .RESET(1'b0), .OCE(1'b1), .AD({a, 1'b0, 4'b1111}), .DI(wide_d[36*i+:36]),
               .DO(wide_q[36*i+:36]));
    end
`else
    logic [W-1:0] mem[512] /* verilator public_flat_rd */;
    logic [W-1:0] r;
    always_ff @(posedge clk) begin
        if (we) mem[a] <= d;
        else r <= mem[a];
        q <= r;
    end
`endif
endmodule
