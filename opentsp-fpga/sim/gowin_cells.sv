// SPDX-License-Identifier: Apache-2.0
// Stand-ins for the Gowin primitives that rtl/mul.sv and rtl/mux.sv instantiate, so that the RTL can be simulated the way the board
// build compiles it. They model only the modes used there, and refuse others where a parameter selects them. They are written from
// the function that the RTL relies on, not from Gowin's own simulation models, which are not redistributable.
/* verilator lint_off DECLFILENAME */
/* verilator lint_off UNUSEDSIGNAL */
/* verilator lint_off UNUSEDPARAM */

module LUT3 #(
    parameter logic [7:0] INIT = 0
) (
    output wire F,
    input  wire I0, I1, I2
);
    assign F = INIT[{I2, I1, I0}];
endmodule

module MUX2_LUT5 (output wire O, input wire I0, I1, S0);
    assign O = S0 ? I1 : I0;
endmodule
module MUX2_LUT6 (output wire O, input wire I0, I1, S0);
    assign O = S0 ? I1 : I0;
endmodule
module MUX2_LUT7 (output wire O, input wire I0, I1, S0);
    assign O = S0 ? I1 : I0;
endmodule
module MUX2_LUT8 (output wire O, input wire I0, I1, S0);
    assign O = S0 ? I1 : I0;
endmodule

module ALU #(
    parameter int ALU_MODE = 0
) (
    input  wire I0, I1, I3, CIN,
    output wire COUT, SUM
);
    if (ALU_MODE != 2) begin : g_mode
        $error("only the add and subtract mode is modelled");
    end
    wire half = I0 ^ I1 ^ !I3;                           // I3: 1 adds, 0 subtracts
    assign SUM = half ^ CIN;
    assign COUT = half ? CIN : I0;
endmodule

module MULT27X36 #(
    parameter PREG_CLK = "BYPASS", OREG_CLK = "BYPASS"
) (
    output logic signed [62:0] DOUT,
    input  wire signed [26:0]  A,
    input  wire signed [35:0]  B,
    input  wire signed [25:0]  D,
    input  wire [1:0]          CLK, CE, RESET,
    input  wire                PSEL, PADDSUB
);
    if (PREG_CLK != "CLK0" | OREG_CLK != "CLK0") begin : g_mode
        $error("only two registers on CLK0 are modelled");
    end
    logic signed [62:0] product;
    always_ff @(posedge CLK[0])
        if (CE[0]) begin
            product <= 63'(A) * 63'(B);
            DOUT <= product;
            if (D != 0 | RESET != 0) $fatal(1, "the pre-adder and the reset are not modelled");
        end
endmodule

module MULT12X12 #(
    parameter AREG_CLK = "BYPASS", BREG_CLK = "BYPASS", PREG_CLK = "BYPASS", OREG_CLK = "BYPASS", OREG_CE = "CE0", OREG_RESET = "RESET0",
    parameter MULT_RESET_MODE = "SYNC"
) (
    output logic signed [23:0] DOUT,
    input  wire signed [11:0]  A, B,
    input  wire [1:0]          CLK, CE, RESET
);
    if (AREG_CLK != "BYPASS" | BREG_CLK != "BYPASS" | PREG_CLK != "BYPASS" | OREG_CLK != "CLK0") begin : g_mode
        $error("only the output register is modelled");
    end
    always_ff @(posedge CLK[0]) if (CE[0]) DOUT <= 24'(A) * 24'(B);
endmodule
