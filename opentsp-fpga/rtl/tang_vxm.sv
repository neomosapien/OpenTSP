// SPDX-License-Identifier: Apache-2.0
// The vector unit: eight lanes that take a 32-lane vector in four beats, the transcendental unit that takes one lane per clock,
// and the fold for Reduce. Two result registers hold what goes back to the stream registers: `lanes` for lane operations, `serial`
// for results that arrive one lane at a time, those of the matrix accumulators included.
//
// Clocks, counted from `start`: the operands' banks appear on q in clocks 4, 5 and 6; lane inputs 9..12; `lanes` is complete in
// clock 22 only. A function's lane k enters in 8 + k; `serial` is complete in clock 40 + L, L the latency of the function.

module tang_vxm (
    input  logic              clk,
    input  logic              reset,
    input  logic              start,
    input  logic [1:0]        kind,                      // 0 lanes, 1 function, 2 reduce
    input  logic [5:0]        fn,                        // of vxm_lane, or of vxm_func
    input  logic [3:0]        t, d,
    input  logic [1:0]        rot_a, rot_b, rot_m,       // bank of each operand's first plane
    input  logic [1:0]        rot_d,                     // of the result's; a Reduce wants it until fold_done
    input  logic [3:0][255:0] q,                         // stream register banks
    input  logic              acc_valid,                 // matrix result for `serial`
    input  logic [4:0]        acc_lane,
    input  logic [31:0]       acc_value,
    input  logic [1:0]        acc_rot,
    output logic [3:0][255:0] lanes,                     // by bank
    output logic [3:0][255:0] serial,
    output logic              fold_done,
    output logic              busy                       // the function unit holds results
);
    localparam logic [1:0] FUNC = 1, REDUCE = 2;

    // -- the operation, held until the next one starts, and its copies for later stages
    localparam int OW = 24;
    logic [9:1][OW-1:0] op;                                                  // op[k] is valid from clock k
    logic [6:1] st;
    always_ff @(posedge clk) begin
        if (start) op[1] <= {kind, fn, t, d, rot_d, rot_a, rot_b, rot_m};
        for (int i = 2; i <= 9; i++) op[i] <= op[i-1];
        st <= {st[5:1], start & !reset};
    end
    function automatic logic [3:0] used(input logic [3:0] a);                // bytes of an element
        case (a)
            4'd0, 4'd4, 4'd8, 4'd11, 4'd12: used = 4'b0001;
            4'd1, 4'd5, 4'd6, 4'd9:         used = 4'b0011;
            default:                        used = 4'b1111;
        endcase
    endfunction

    // -- operands. The first is held longest: it also feeds the serial units.
    logic [3:0][255:0] fa, fb, fm;
    always_ff @(posedge clk) begin
        if (st[4]) fa <= q;
        if (st[5]) fb <= q;
        if (st[6]) fm <= q;
    end

    // -- the element counter: four beats, or 32 lanes for the function unit, or what the fold asks for
    logic [4:0] e, e1, e2;                                                   // {beat, lane in the beat} from clock 5
    logic run, folding;
    logic [4:0] fold_e;
    logic [1:0] beat, beat_b, beat_m;
    logic serial_op;
    assign serial_op = op[5][OW-1-:2] != 0;
    assign beat = folding ? fold_e[4:3] : e[4:3];
    always_ff @(posedge clk) begin
        if (st[4]) begin
            run <= op[4][OW-1-:2] != REDUCE;
            e <= '0;
        end else if (run) begin
            e <= e + (serial_op ? 5'd1 : 5'd8);
            if (serial_op ? &e : &e[4:3]) run <= 1'b0;
        end
        e1 <= folding ? fold_e : e;
        e2 <= e1;
        beat_b <= beat;
        beat_m <= beat_b;
        if (reset) run <= 1'b0;
    end

    // -- lane select, then rotation of the banks into byte planes
    logic [7:0][3:0][7:0] sa, sb, sm;                                        // by bank
    logic [7:0][31:0] ra, rb, rm, a, a1, b;
    function automatic logic [31:0] planes(input logic [3:0][7:0] v, input logic [1:0] rot, input logic [3:0] u);
        for (int k = 0; k < 4; k++) planes[8*k+:8] = u[k] ? v[rot + 2'(k)] : 8'd0;
    endfunction
    logic [31:0] tx, fold_a;
    logic fold_in;
    always_ff @(posedge clk) begin
        for (int p = 0; p < 8; p++) begin
            for (int k = 0; k < 4; k++) begin
                sa[p][k] <= fa[k][{beat, 3'(p), 3'b0}+:8];
                sb[p][k] <= fb[k][{beat_b, 3'(p), 3'b0}+:8];
                sm[p][k] <= fm[k][{beat_m, 3'(p), 3'b0}+:8];
            end
            ra[p] <= planes(sa[p], op[6][5:4], used(op[6][15:12]));
            rb[p] <= planes(sb[p], op[7][3:2], used(op[7][15:12]));
            rm[p] <= planes(sm[p], op[8][1:0], used(op[8][15:12]));
            a1[p] <= ra[p];
            a[p]  <= a1[p];
            b[p]  <= rb[p];
        end
        if (fold_in) begin
            a[0] <= fold_a;
            b[0] <= tx;
        end
        tx <= ra[e2[2:0]];
    end

    // -- the lanes
    logic [7:0][31:0] r;
    for (genvar p = 0; p < 8; p++) begin : g_lane
        vxm_lane u_lane (.clk, .fn(op[9][21:16]), .t(op[9][15:12]), .d(op[9][11:8]), .x(a[p]), .y(b[p]), .m(rm[p]), .r(r[p]));
    end
    logic v18;
    logic [1:0] b18, rot18;
    delay #(.W(5), .N(13)) u_beat (.clk, .d({run & !serial_op, e[4:3], op[5][7:6]}), .q({v18, b18, rot18}));
    always_ff @(posedge clk)
        if (v18)
            for (int p = 0; p < 8; p++)
                for (int k = 0; k < 4; k++) lanes[k][{b18, 3'(p), 3'b0}+:8] <= r[p][{2'(k) - rot18, 3'b0}+:8];

    // -- the function unit
    logic f_in, f_valid;
    logic [4:0] f_lane, f_tag;
    logic [1:0] f_rot;
    logic [31:0] f_value;
    delay #(.W(6), .N(3)) u_lane_number (.clk, .d({run & op[5][OW-1-:2] == FUNC, e}), .q({f_in, f_lane}));
    vxm_func #(.TAG(7)) u_func (.clk, .reset, .in_valid(f_in), .fn(op[8][17:16]), .in_tag({op[8][7:6], f_lane}), .x(tx), .out_valid(f_valid), .out_tag({f_rot, f_tag}),
                     .r(f_value), .busy);

    // -- Reduce: two folds of sixteen lanes each, in fifteen steps of eleven clocks after the first element. An element that is asked
    // for in phase 0 or 1 is in tx in phase 3 or 4, and its sum comes out of lane 0 in phase 13 or 14, which is 2 or 3 of the next step.
    logic [3:0] step;
    logic [3:0] phase;
    logic [1:0][31:0] sum;
    logic clear, sum0, sum1;
    assign fold_e = {phase[0], step};
    assign fold_in = folding & step != 0 & (phase == 3 | phase == 4);
    assign fold_a = phase == 3 ? sum[0] : sum[1];
    assign clear = st[5] & op[5][OW-1-:2] == REDUCE;
    assign sum0 = step == 0 ? phase == 3 : phase == 13 | (phase == 2 & step != 1);
    assign sum1 = step == 0 ? phase == 4 : phase == 14 | (phase == 3 & step != 1);
    assign fold_done = folding & phase == 15;                                // `serial` is complete from the next clock on
    always_ff @(posedge clk) begin
        phase <= phase + 4'd1;
        if (phase == 10 & step != 15) begin
            phase <= '0;
            step <= step + 4'd1;
        end
        if (clear) begin
            folding <= 1'b1;
            step <= '0;
            phase <= '0;
        end
        if (fold_done | reset) folding <= 1'b0;
        if (folding & sum0) sum[0] <= step == 0 ? tx : r[0];
        if (folding & sum1) sum[1] <= step == 0 ? tx : r[0];
    end

    // -- the serial results
    logic s_valid;
    logic [4:0] s_lane;
    logic [31:0] s_value;
    logic [1:0] s_rot;
    always_comb begin
        s_valid = acc_valid | f_valid | (folding & phase >= 14);
        s_lane = acc_lane;
        s_value = acc_value;
        s_rot = acc_rot;
        if (f_valid) begin
            s_lane = f_tag;
            s_value = f_value;
            s_rot = f_rot;
        end else if (folding) begin
            s_lane = {phase[0], 4'd0};
            s_value = phase[0] ? sum[1] : sum[0];
            s_rot = rot_d;
        end
    end
    always_ff @(posedge clk)
        for (int l = 0; l < 32; l++)
            if (clear | (s_valid & s_lane == 5'(l)))
                for (int k = 0; k < 4; k++) serial[k][8*l+:8] <= clear ? 8'd0 : s_value[{2'(k) - s_rot, 3'b0}+:8];
endmodule
