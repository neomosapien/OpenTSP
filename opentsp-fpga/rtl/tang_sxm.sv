// SPDX-License-Identifier: Apache-2.0
// The switch unit: Shift, Permute, Distribute and LoadMap on one stream per clock. The operand arrives five clocks after the
// operation, the result is ready in clock 6. The sixteen maps are shared by all queues.

module tang_sxm (
    input  logic         clk,
    input  logic [2:0]   op,                             // 0 shift, 1 permute, 2 distribute, 5 load map
    input  logic [9:0]   param,                          // shift: {down, distance}; else the map in the low bits
    input  logic         load,                           // the operation is a LoadMap
    input  logic [255:0] x,
    output logic [255:0] r
);
    logic [2:0] op3;
    logic [9:0] param3;
    delay #(.W(13), .N(3)) u_op (.clk, .d({op, param}), .q({op3, param3}));
    logic load5;
    logic [3:0] map5;
    delay #(.W(5), .N(5)) u_load (.clk, .d({load, param[3:0]}), .q({load5, map5}));
    logic [31:0][5:0] entry, value;                                          // {32 or more, lane}
    logic [191:0] maps[16];
    always_ff @(posedge clk) begin
        if (load5) maps[map5] <= value;
        entry <= maps[param3[3:0]];
    end
    logic [2:0] op4;
    logic [9:0] param4;
    always_ff @(posedge clk) {op4, param4} <= {op3, param3};

    logic [31:0][4:0] from;
    logic [31:0] zero;
    for (genvar l = 0; l < 32; l++) begin : g_lane
        logic [6:0] up, down;
        logic far;
        assign value[l] = {|x[8*l+5+:3], x[8*l+:5]};
        assign up = 7'(l) - {2'b0, param4[4:0]};
        assign down = 7'(l) + {2'b0, param4[4:0]};
        assign far = |param4[8:5];
        always_ff @(posedge clk) begin
            case (op4)
                3'd1: begin
                    from[l] <= entry[l][4:0];
                    zero[l] <= entry[l][5];
                end
                3'd2: begin
                    from[l] <= {l >= 16, entry[l][3:0]};
                    zero[l] <= |entry[l][5:4];
                end
                default: begin
                    from[l] <= param4[9] ? down[4:0] : up[4:0];
                    zero[l] <= far | (param4[9] ? down[5] : up[5]);
                end
            endcase
            r[8*l+:8] <= zero[l] ? 8'd0 : x[{from[l], 3'b0}+:8];
        end
    end
endmodule
