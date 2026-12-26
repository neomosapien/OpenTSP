// SPDX-License-Identifier: Apache-2.0
// The switch unit: Shift, Permute, Distribute and LoadMap on one stream, eight lanes per clock, so an operation starts every fourth
// clock at the earliest. The operand is there five clocks after the operation and stays for four; the result is complete in clock 9
// only. The sixteen maps are shared by all queues.

module tang_sxm (
    input  logic         clk,
    input  logic         reset,
    input  logic         start,
    input  logic [2:0]   op,                             // 0 shift, 1 permute, 2 distribute, 5 load map
    input  logic [9:0]   param,                          // shift: {down, distance}; else the map in the low bits
    input  logic [255:0] x,
    output logic [255:0] r
);
    localparam logic [2:0] PERMUTE = 1, DISTRIBUTE = 2, LOAD = 5;
    logic start3, start4;
    logic [2:0] op3, op4;
    logic [9:0] param3, param4;
    delay #(.W(14), .N(3)) u_op (.clk, .d({start & !reset, op, param}), .q({start3, op3, param3}));
    logic [31:0][5:0] entry, value;                                          // {32 or more, lane}
    logic [191:0] maps[16];
    logic load5;
    logic [1:0] beat, beat5;
    always_ff @(posedge clk) begin
        start4 <= start3;
        load5 <= start4 & op4 == LOAD;
        if (load5) maps[param4[3:0]] <= value;
        if (start3) {op4, param4, entry} <= {op3, param3, maps[param3[3:0]]};
        beat <= start3 ? 2'd0 : beat + 2'd1;                                 // valid from clock 4
        beat5 <= beat;
    end
    for (genvar l = 0; l < 32; l++) begin : g_value
        assign value[l] = {|x[8*l+5+:3], x[8*l+:5]};
    end

    for (genvar p = 0; p < 8; p++) begin : g_lane
        logic [4:0] lane;
        logic [5:0] e, moved;
        logic [4:0] from;
        logic zero;
        logic [7:0] v;
        assign lane = {beat, 3'(p)};
        assign e = entry[lane];
        assign moved = param4[9] ? {1'b0, lane} + {1'b0, param4[4:0]} : {1'b0, lane} - {1'b0, param4[4:0]};
        // a tree of four-way selections, which is what the logic cells do well
        logic [7:0][7:0] s1;
        logic [1:0][7:0] s2;
        for (genvar i = 0; i < 8; i++) begin : g_first assign s1[i] = x[{3'(i), from[1:0], 3'b0}+:8]; end
        for (genvar i = 0; i < 2; i++) begin : g_second assign s2[i] = s1[{1'(i), from[3:2]}]; end
        assign v = s2[from[4]];
        always_ff @(posedge clk) begin
            case (op4)
                PERMUTE: {zero, from} <= e;
                DISTRIBUTE: {zero, from} <= {|e[5:4], lane[4], e[3:0]};
                default: {zero, from} <= {moved[5] | (|param4[8:5]), moved[4:0]};
            endcase
            r[{beat5, 3'(p), 3'b0}+:8] <= zero ? 8'd0 : v;
        end
    end
endmodule
