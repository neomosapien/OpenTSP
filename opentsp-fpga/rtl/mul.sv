// SPDX-License-Identifier: Apache-2.0
// Signed multipliers on the Arora V DSP blocks, two clocks of latency. With GOWIN_DSP the primitives are instantiated, so that
// every tool uses them; without it the same function is plain Verilog.

module mul27x36 (
    input  logic               clk,
    input  logic signed [26:0] a,
    input  logic signed [35:0] b,
    output logic signed [62:0] p
);
`ifdef GOWIN_DSP
    MULT27X36 #(.PREG_CLK("CLK0"), .OREG_CLK("CLK0")) u (.DOUT(p), .A(a), .B(b), .D(26'b0), .CLK({1'b0, clk}), .CE(2'b11), .RESET(2'b00),
                                                         .PSEL(1'b0), .PADDSUB(1'b0));
`else
    logic signed [62:0] q;
    always_ff @(posedge clk) begin
        q <= 63'(a) * 63'(b);
        p <= q;
    end
`endif
endmodule
