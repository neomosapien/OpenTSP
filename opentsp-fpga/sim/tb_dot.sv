// SPDX-License-Identifier: Apache-2.0
module tb_dot (input logic clk, input logic [31:0] in_[32], output logic [31:0] r);
    logic [31:0][15:0] w, x;
    for (genvar i = 0; i < 32; i++) begin : g_in
        assign w[i] = in_[i/2][16*(i%2)+:16];
        assign x[i] = in_[16+i/2][16*(i%2)+:16];
    end
    mxm_dot dut (.clk, .w, .x, .r);
endmodule
