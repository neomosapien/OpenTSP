// SPDX-License-Identifier: Apache-2.0
// The tang138k OpenTSP core: 24 SRAM slices, the vector, matrix and switch units, the stream registers, and the host FIFOs.
//
// Seven queue generators run ahead of the machine and give their instructions as events of architectural cycles. The issue stage
// below starts the current cycle's events as ports become free; the cycle ends when all of them have started. A cycle therefore
// takes one clock or more, and nothing in a program's result depends on how many. An empty ingress FIFO only stretches a cycle.
//
// Every operation has a fixed number of clocks from its start to the write of its result into the stream registers, and reserves
// the ports for that clock when it starts. That number is at most the operation's d_func plus the shortest flow to a reader, so a
// result is always there in time, even at one clock per cycle.
//
// A stage: load the text of its queues (while another stage runs), then pulse `start` when `done` is high. The SRAM keeps its
// contents between stages; the matrix unit's state and the stream registers do not survive.

module tang_core (
    input  logic         clk,
    input  logic         reset,
    input  logic         load_valid,
    input  logic [7:0]   load_queue,
    input  logic [31:0]  load_unit,
    output logic         load_ready,
    input  logic         start,
    output logic         done,
    output logic [7:0]   error,                          // sticky: instruction not supported, one bit per generator
    // host to chip: valid and ready
    input  logic         in_valid,
    input  logic [255:0] in_data,
    output logic         in_ready,
    output logic         in_taken,                       // a vector left the ingress FIFO
    // chip to host
    output logic         out_valid,
    output logic [255:0] out_data,
    input  logic         out_ready,
    output logic         cycle_end                       // an architectural cycle ends, for counters
);
`include "tang.svh"
    // Clocks from the start of an operation to the stream register banks' write stage. The planes of results from the vector unit are
    // rotated into bank order one clock before.
    localparam int W_COMMON = 10, W_VXM = 22, W_ACC = 45, W_FOLD = 2, W_EXP = 40 + 27, W_TANH = 40 + 47, W_RSQRT = 40 + 31;

    logic restart;
    always_ff @(posedge clk) restart <= start & !reset;

    // -- queue generators ---------------------------------------------------------------------------------------------------------
    logic [6:0] head_ok, head_done, head_take, gen_error;
    logic advance;
    logic text_valid, text_end;
    logic text_unit_queues;                                                  // the fetched text is for the matrix or switch queues
    logic [3:0] text_queue;
    logic [31:0] text_unit;

    logic [3:0] load_mem;
    logic load_v, load_u, load_c;
    logic [2:0] load_slice, load_link;
    logic [3:0] load_unit_queue;
    logic [6:0] ready;
    always_comb begin
        for (int g = 0; g < 4; g++) load_mem[g] = load_valid & load_queue < 88 & load_queue[1:0] == 2'(g);
        load_slice = load_queue >= 44 ? 3'(load_queue[5:2] - 4'd8) : load_queue[4:2];
        load_v = load_valid & load_queue >= 88 & load_queue < 104;
        load_u = load_valid & load_queue >= 104 & load_queue < 126;
        load_c = load_valid & load_queue >= 126;
        case (load_queue)                                                    // 104..106, 116..119, 122..124
            8'd104: load_unit_queue = 4'd0;
            8'd105: load_unit_queue = 4'd1;
            8'd106: load_unit_queue = 4'd2;
            8'd122: load_unit_queue = 4'd8;
            8'd123: load_unit_queue = 4'd9;
            8'd124: load_unit_queue = 4'd10;
            default: load_unit_queue = {2'b01, load_queue[1:0]};
        endcase
        case (load_queue)
            8'd126: load_link = 3'd0;
            8'd127: load_link = 3'd1;
            8'd128: load_link = 3'd2;
            8'd129: load_link = 3'd3;
            8'd140: load_link = 3'd4;
            default: load_link = 3'd5;
        endcase
        load_ready = &ready & !start & !restart;
    end

    localparam logic [1:0] LANES = 0, FUNC = 1, REDUCE = 2, FETCH = 3;       // kinds of the vector unit's events
    localparam logic [2:0] U_IWS = 0, U_ABC = 1, U_ACC = 2, U_FETCH = 3, U_SXM = 4, U_MAP = 5;
    // What the current events are and need, from registers. Banks are of the stream registers: rd are read, wr written.
    logic [3:0][3:0] m_rd, m_wr;                                             // of a write into a slice, and of a read from one
    logic v_due, u_due, c_due;
    logic v_can, v_can_serial, v_fetch_due;                                  // v_can: an operation that could start now; serial: no lane one
    logic [3:0] v_rd, v_fetch_rd;                                            // of its first operand
    logic u_iws_due, u_acc_due, u_fetch_due, u_abc_can, u_sxm_can, u_map_can;
    logic [3:0] u_wr;                                                        // of the switch unit's result, if the unit is free
    logic c_send_can, c_rx_due;
    logic [3:0] c_rd, c_wr;
    // whether there will be room in the next clock, if this one takes an event of the queue, and if not
    logic v_ready_next, abc_open_t, abc_open_n, switch_open_t, switch_open_n;
    logic [3:0][23:0] m_event;
    for (genvar g = 0; g < 4; g++) begin : g_mem_queues
        logic v, r;
        logic [1:0] k;
        logic [3:0] w;
        logic [23:0] d, n;
        function automatic logic [7:0] classes(input logic [23:0] x);        // {write, slice, word, bank, stream register word}
            for (int b = 0; b < 4; b++) {classes[4+b], classes[b]} = x[11:10] == 2'(b) ? {x[23], !x[23]} : 2'b00;
        endfunction
        mem_queues u_queues (.clk, .reset, .restart, .load_valid(load_mem[g] & load_ready), .load_queue(load_slice), .load_unit,
                             .load_ready(ready[g]), .out_valid(v), .out_kind(k), .out_wait(w), .out_data(d), .out_ready(r),
                             .error(gen_error[g]));
        event_head #(.W(24), .C(8)) u_head (.clk, .restart(restart | reset), .in_valid(v), .in_kind(k), .in_wait(w), .in_data(d), .in_ready(r),
                                     .due({m_rd[g], m_wr[g]}), .open_t('1), .open_n('1), .data(m_event[g]), .n_data(n), .h_class(classes(m_event[g])),
                                     .n_class(classes(n)), .take(head_take[g]), .ok(head_ok[g]), .done(head_done[g]),
                                     .advance);
    end

    logic [90:0] v_event;
    logic [58:0] u_event;
    logic [20:0] c_event;
    if (1) begin : g_vxm_queues
        logic v, r, v1;
        logic [1:0] k, k1;
        logic [3:0] w, w1;
        logic [73:0] d;
        logic [90:0] e, e1, n;
        function automatic logic [11:0] classes(input logic [90:0] x);       // {bad, kind, ..., banks of a, banks of d}
            logic f;
            f = x[89:88] == FETCH;
            classes = {1'b1, f, !f, !f & x[89:88] != LANES, f ? x[7:4] : 4'd0, f ? 4'd0 : x[7:4]};
        endfunction
        unit_queues #(.NQ(16)) u_queues (.clk, .reset, .restart, .load_valid(load_v & load_ready), .load_queue(load_queue[3:0] ^ 4'd8), .load_unit,
                                         .load_ready(ready[4]), .text_valid(text_valid & !text_unit_queues), .text_queue, .text_unit,
                                         .text_end(text_end & !text_unit_queues), .out_valid(v), .out_kind(k), .out_wait(w),
                                         .out_data(d), .out_ready(r), .error(gen_error[4]));
        decode_vxm u_decode (.in(d), .out(e));
        always_ff @(posedge clk) begin
            v1 <= v & !restart & !reset;
            {k1, w1, e1} <= {k, w, e};
        end
        event_head #(.W(91), .C(12)) u_head (.clk, .restart(restart | reset), .in_valid(v1), .in_kind(k1), .in_wait(w1), .in_data(e1), .in_ready(r),
                                     .due({v_due, v_fetch_due, v_can, v_can_serial, v_fetch_rd, v_rd}), .data(v_event), .n_data(n), .h_class(classes(v_event)),
                                     .n_class(classes(n)), .open_t({2'b11, {2{v_ready_next}}, 4'hF, {4{v_ready_next}}}),
                                     .open_n({2'b11, {2{v_ready_next}}, 4'hF, {4{v_ready_next}}}), .take(head_take[4]), .ok(head_ok[4]), .done(head_done[4]), .advance);
    end
    if (1) begin : g_unit_queues
        logic v, r, v1;
        logic [1:0] k, k1;
        logic [3:0] w, w1;
        logic [73:0] d;
        logic [58:0] e, e1, n;
        function automatic logic [10:0] classes(input logic [58:0] x);       // {bad, kind, queue, s, d, banks of s, banks of d, 13 bits}
            logic [2:0] kind;
            kind = x[57:55];
            classes = {1'b1, kind == U_IWS, kind == U_ACC, kind == U_FETCH, kind == U_ABC, kind == U_SXM, kind == U_MAP,
                       kind == U_SXM ? x[16:13] : 4'd0};
        endfunction
        function automatic logic [10:0] open(input logic abc, input logic switch);
            open = {4'hF, abc, switch, switch, {4{switch}}};
        endfunction
        unit_queues #(.NQ(11)) u_queues (.clk, .reset, .restart, .load_valid(load_u & load_ready), .load_queue(load_unit_queue), .load_unit,
                                         .load_ready(ready[5]), .text_valid(text_valid & text_unit_queues), .text_queue, .text_unit,
                                         .text_end(text_end & text_unit_queues), .out_valid(v), .out_kind(k), .out_wait(w),
                                         .out_data(d), .out_ready(r), .error(gen_error[5]));
        decode_unit u_decode (.in(d), .out(e));
        always_ff @(posedge clk) begin
            v1 <= v & !restart & !reset;
            {k1, w1, e1} <= {k, w, e};
        end
        event_head #(.W(59), .C(11)) u_head (.clk, .restart(restart | reset), .in_valid(v1), .in_kind(k1), .in_wait(w1), .in_data(e1), .in_ready(r),
                                     .due({u_due, u_iws_due, u_acc_due, u_fetch_due, u_abc_can, u_sxm_can, u_map_can, u_wr}),
                                     .data(u_event), .n_data(n), .h_class(classes(u_event)), .n_class(classes(n)),
                                     .open_t(open(abc_open_t, switch_open_t)), .open_n(open(abc_open_n, switch_open_n)), .take(head_take[5]), .ok(head_ok[5]), .done(head_done[5]), .advance);
    end
    if (1) begin : g_link_queues
        logic v, r, v1;
        logic [1:0] k, k1;
        logic [3:0] w, w1;
        logic [72:0] d;
        logic [20:0] e, e1, n;
        function automatic logic [10:0] classes(input logic [20:0] x);       // {bad, receives, stream, banks}
            classes = {1'b1, x[19], !x[19], x[19] ? x[3:0] : 4'd0, x[19] ? 4'd0 : x[3:0]};
        endfunction
        unit_queues #(.NQ(6)) u_queues (.clk, .reset, .restart, .load_valid(load_c & load_ready), .load_queue(load_link), .load_unit,
                                        .load_ready(ready[6]), .text_valid(1'b0), .text_queue(3'd0), .text_unit(32'd0), .text_end(1'b0),
                                        .out_valid(v), .out_kind(k), .out_wait(w), .out_data(d), .out_ready(r), .error(gen_error[6]));
        decode_link u_decode (.in(d), .out(e));
        always_ff @(posedge clk) begin
            v1 <= v & !restart & !reset;
            {k1, w1, e1} <= {k, w, e};
        end
        event_head #(.W(21), .C(11)) u_head (.clk, .restart(restart | reset), .in_valid(v1), .in_kind(k1), .in_wait(w1), .in_data(e1), .in_ready(r),
                                     .due({c_due, c_rx_due, c_send_can, c_wr, c_rd}), .data(c_event), .n_data(n), .h_class(classes(c_event)),
                                     .n_class(classes(n)), .open_t({2'b11, egress_room, 8'hFF}), .open_n({2'b11, egress_room, 8'hFF}), .take(head_take[6]), .ok(head_ok[6]), .done(head_done[6]), .advance);
    end

    // -- the events, by field ------------------------------------------------------------------------------------------------------
    logic v_bad, u_bad, c_bad, c_rx;
    logic [1:0] v_kind, v_operands;
    logic [5:0] v_fn;
    logic [3:0] v_t, v_d, v_queue, va_banks, vd_banks;
    logic [14:0] va, vb, vm, vd;
    assign {v_bad, v_kind, v_fn, v_t, v_d, v_queue, v_operands, va, vb, vm, vd, va_banks, vd_banks} = v_event;
    logic [2:0] u_kind, u_op;
    logic [3:0] u_queue, us_banks, ud_banks;
    logic [14:0] us, ud;
    logic [9:0] u_param;
    assign {u_bad, u_kind, u_queue, us, ud, us_banks, ud_banks, u_op, u_param} = u_event;
    logic [14:0] cg;
    logic [3:0] cg_banks;
    assign {c_bad, c_rx, cg, cg_banks} = c_event;
    logic [3:0][1:0] m_bank;
    for (genvar g = 0; g < 4; g++) begin : g_fields
        assign m_bank[g] = m_event[g][11:10];
    end

    // -- reservations: entry k is about the clock k clocks from now ------------------------------------------------------------------
    logic [3:0][W_TANH:0] slot;                                              // write stage of a stream register bank
    logic [W_TANH:0] turn_v, turn_s;                                         // the write is of lane results or serial results
    logic [3:0] common_taken;
    assign common_taken = {slot[3][W_COMMON], slot[2][W_COMMON], slot[1][W_COMMON], slot[0][W_COMMON]};
    // The same for the units, whose results also need the rotation. Entries move by one per clock and none is made at these
    // places, so what a clock needs is known in the one before.
    logic [3:0] lanes_taken;                                                 // for a lane operation that starts now, per bank
    logic acc_fits;                                                          // for an accumulate
    logic fold_fits;                                                         // for the fold of the Reduce at the head
    logic func_fits;                                                         // for the function at the head, which has not just come
    function automatic logic fits(input logic [3:0][W_TANH+1:0] s, input logic [W_TANH+1:0] t, input logic [3:0] need, input int k);
        fits = !t[k] & !((s[0][k] & need[0]) | (s[1][k] & need[1]) | (s[2][k] & need[2]) | (s[3][k] & need[3]));
    endfunction
    logic [3:0][W_TANH+1:0] slot_next;                                       // entry k + 1 is about k clocks from the next one
    logic [W_TANH+1:0] turn_next;
    always_comb begin
        for (int b = 0; b < 4; b++) slot_next[b] = {1'b0, slot[b]};
        turn_next = {1'b0, turn_v | turn_s};
    end

    // -- the vector unit's events ----------------------------------------------------------------------------------------------------
    logic [5:0] v_wait;                                                      // clocks until the unit can start again
    logic v_open;                                                    // v_open: started, not yet complete
    logic [1:0] v_part;                                                      // clocks since the start, up to three
    logic [4:0] v_clocks;
    logic fold_done, folded, func_busy;
    logic [1:0] func_last;
    logic [2:0] serial_out;                                                  // results on their way to the serial register
    logic serial_none, serial_room;                                          // it is zero, below three
    logic serial_acc;                                                        // they come from the accumulators
    logic v_fits, v_start, v_take, fold_out;
    always_comb begin
        case (v_kind)
            LANES: v_fits = (vd_banks & lanes_taken) == 0;
            FUNC: v_fits = func_fits & (serial_none | (!serial_acc & serial_room & (func_last == v_fn[1:0])));
            REDUCE: v_fits = serial_none;
            default: v_fits = 1'b0;
        endcase
    end
    assign v_ready_next = !v_start & v_wait <= 1 & (!v_open | (v_take & v_kind != REDUCE));
    assign v_start = v_can & v_fits;
    assign fold_out = folded & fold_fits;
    always_ff @(posedge clk) begin
        for (int b = 0; b < 4; b++) lanes_taken[b] <= slot_next[b][W_VXM+1] | turn_next[W_VXM+1];
        acc_fits <= fits(slot_next, turn_next, 4'b1111, W_ACC + 1);
        fold_fits <= fits(slot_next, turn_next, vd_banks, W_FOLD + 1);
        func_fits <= v_can_serial & !v_start & fits(slot_next, turn_next, vd_banks, (v_fn[1:0] == 0 ? W_TANH : v_fn[1:0] == 1 ? W_EXP : W_RSQRT) + 1);
        if (reset | restart) begin
            lanes_taken <= '0;
            acc_fits <= 1'b1;
            func_fits <= 1'b0;
        end
    end
    always_comb begin
        case (v_kind)
            LANES: v_take = v_operands == 1 ? v_start : v_open & v_part == v_operands - 2'd1;
            FUNC: v_take = v_open & v_clocks == 30;
            REDUCE: v_take = fold_out;
            default: v_take = 1'b0;
        endcase
    end
    // the operands follow each other without a gap, so later ones have the ports for sure
    logic [3:0] later_banks, vm_banks, v_reads;                              // later: of the operand that is read now, not the first
    logic [14:0] v_group, vm1, later;
    logic v_later;
    always_ff @(posedge clk) begin
        later_banks <= v_start ? banks(vb) : vm_banks;                       // starts are at least four clocks apart
        vm_banks <= v_start ? banks(vm) : 4'd0;
        v_later <= v_start ? banks(vb) != 0 : vm_banks != 0;
        later <= v_start ? vb : vm1;
        vm1 <= vm;
    end
    assign v_reads = v_rd | later_banks;
    assign v_group = v_later ? later : va;

    // -- slice references: a bank's port goes to the vector unit's operand, then to the lowest group that asks for it, then to others
    logic [3:0] m_put, m_get;
    logic [3:0] rd_used, wr_used;                                            // banks whose read or write port is not left for others
    always_comb begin
        rd_used = v_reads;
        wr_used = common_taken;
        for (int g = 0; g < 4; g++) begin
            m_put[g] = (m_rd[g] & ~rd_used) != 0;
            m_get[g] = (m_wr[g] & ~wr_used) != 0;
            rd_used = rd_used | m_rd[g];
            wr_used = wr_used | m_wr[g];
        end
    end

    // -- the shared stream register port: fetches, matrix products, the switch unit, the egress, and installs when nothing else reads
    logic second_waits, second_now;                                          // a fetch's second vector: due in the next cycle, or in this
    logic [14:0] second_group;
    logic text_busy;
    assign switch_open_n = switch_wait <= 1;
    assign switch_open_t = switch_wait <= 1 & !u_switch;
    logic iw_room, iw_pending, iw_overdue, acc_ready;
    logic [14:0] iw_group;
    logic [9:0] egress_used;
    logic egress_room;
    logic x_second, x_vfetch, x_unit, x_send, x_any, x_go, x_writes, iw_go;
    logic [14:0] x_group, rd_group;
    logic [3:0] x_banks, iw_banks, second_banks;
    logic v_fetch, u_fetch;                                                  // a fetch is due and none under way; a clock late
    logic [1:0] switch_wait;                                                 // clocks until the switch unit can start
    logic u_switch;
    assign u_switch = u_sxm_can | u_map_can;
    assign x_second = second_now;
    assign x_vfetch = v_fetch;
    assign x_unit = u_abc_can | u_switch | u_fetch;
    assign x_send = c_send_can;
    logic pick_v, pick_u, pick_c;
    assign pick_v = !x_second & x_vfetch;
    assign pick_u = !x_second & !x_vfetch & x_unit;
    assign pick_c = !x_second & !x_vfetch & !x_unit & x_send;
    assign x_any = x_second | x_vfetch | x_unit | x_send;
    always_comb begin
        if (x_second) x_group = second_group;
        else if (x_vfetch) x_group = va;
        else if (x_unit) x_group = us;
        else x_group = cg;
        x_banks = x_second ? second_banks : x_vfetch ? v_fetch_rd : x_unit ? us_banks : x_send ? c_rd : 4'd0;
    end
    assign x_writes = pick_u & u_sxm_can;
    // whether each could go, before the choice among them
    logic second_fits, vfetch_fits, unit_fits, send_fits;
    assign second_fits = (second_banks & rd_used) == 0;
    assign vfetch_fits = (v_fetch_rd & rd_used) == 0;
    assign unit_fits = (us_banks & rd_used) == 0 & (u_wr & wr_used) == 0;
    assign send_fits = (c_rd & rd_used) == 0;
    logic go_v, go_u, go_c;
    assign go_v = pick_v & vfetch_fits;
    assign go_u = pick_u & unit_fits;
    assign go_c = pick_c & send_fits;
    assign x_go = x_second ? second_fits : x_vfetch ? vfetch_fits : x_unit ? unit_fits : x_send & send_fits;
    logic fetch_go;
    assign fetch_go = go_v | (go_u & u_fetch);

    // -- the host's vectors: a result like the switch unit's
    logic [9:0] ingress_have;
    logic ingress_some;                                                      // not zero
    logic rx_can, rx_go;
    assign rx_can = c_rx_due & ingress_some & !u_sxm_can;
    assign rx_go = rx_can & (c_wr & wr_used) == 0;

    // -- installs
    assign iw_banks = banks(iw_group);
    assign iw_go = iw_pending & !x_any & (iw_banks & rd_used) == 0;
    assign rd_group = x_any ? x_group : iw_group;

    // -- the unit events that read no streams now
    logic iw_push, acc_push;
    assign iw_push = u_iws_due & iw_room;
    assign acc_push = u_acc_due & acc_ready & acc_fits
                      & (serial_none | (serial_acc & serial_room)) & !v_can_serial & !(v_open & v_kind == REDUCE);

    // -- the end of a cycle
    logic busy, all_done, running;
    logic [4:0] quiet;
    assign head_take = {rx_go | go_c, iw_push | acc_push | go_u, v_take | go_v, m_put | m_get};
    assign all_done = &head_done;
    assign advance = &head_ok & (!second_now | second_fits) & !iw_overdue & !all_done & !restart;
    assign cycle_end = advance;

    logic v_starts_serial;
    assign v_starts_serial = v_start & v_kind == FUNC;
    logic serial_more;
    assign serial_more = v_starts_serial | acc_push | fold_out;
    logic mxm_idle;
    always_ff @(posedge clk) begin
        v_wait <= v_start ? (v_kind == LANES ? 6'd3 : v_kind == FUNC ? 6'd31 : 6'd63) : v_wait == 0 ? 6'd0 : v_wait - 6'd1;
        if (v_start) begin
            v_open <= !v_take;
            v_part <= 2'd1;
            v_clocks <= 5'd1;
            if (v_kind == FUNC) func_last <= v_fn[1:0];
        end else begin
            v_part <= v_part + 2'd1;
            v_clocks <= v_clocks + 5'd1;
            if (v_take) v_open <= 1'b0;
        end
        if (v_open & v_kind == REDUCE) v_wait <= v_take ? 6'd3 : 6'd63;
        folded <= (folded | fold_done) & !fold_out;
        switch_wait <= go_u & u_switch ? 2'd3 : switch_wait == 0 ? 2'd0 : switch_wait - 2'd1;
        v_fetch <= v_fetch_due & !fetch_go & !text_busy & !second_waits & !second_now;
        u_fetch <= u_fetch_due & !fetch_go & !text_busy & !second_waits & !second_now & !v_fetch_due;

        second_now <= advance ? fetch_go | second_waits : second_now & !second_fits;
        second_waits <= !advance & (fetch_go | second_waits);
        if (fetch_go) begin
            second_group <= go_v ? {va[14:9], va[8:3] - 6'd1, va[2:0]} : {us[14:9], us[8:3] - 6'd1, us[2:0]};
            second_banks <= go_v ? {va_banks[0], va_banks[3:1]} : {us_banks[0], us_banks[3:1]};
        end

        for (int b = 0; b < 4; b++) slot[b] <= slot[b] >> 1;
        turn_v <= turn_v >> 1;
        turn_s <= turn_s >> 1;
        for (int b = 0; b < 4; b++) begin
            if (v_start & vd_banks[b])
                case (v_kind)
                    LANES: slot[b][W_VXM-1] <= 1'b1;
                    FUNC: slot[b][(v_fn[1:0] == 0 ? W_TANH : v_fn[1:0] == 1 ? W_EXP : W_RSQRT)-1] <= 1'b1;
                    default: ;
                endcase
            if (fold_out & vd_banks[b]) slot[b][W_FOLD-1] <= 1'b1;
            if (acc_push) slot[b][W_ACC-1] <= 1'b1;
            if ((x_go & x_writes & ud_banks[b]) | (rx_go & cg_banks[b])) slot[b][W_COMMON-1] <= 1'b1;
            for (int g = 0; g < 4; g++) if (m_get[g] & m_wr[g][b]) slot[b][W_COMMON-1] <= 1'b1;
        end
        if (v_start & v_kind == LANES) turn_v[W_VXM-1] <= 1'b1;
        if (v_start & v_kind == FUNC) turn_s[(v_fn[1:0] == 0 ? W_TANH : v_fn[1:0] == 1 ? W_EXP : W_RSQRT)-1] <= 1'b1;
        if (fold_out) turn_s[W_FOLD-1] <= 1'b1;
        if (acc_push) turn_s[W_ACC-1] <= 1'b1;
        serial_out <= serial_out + 3'(serial_more) - 3'(turn_s[0]);
        serial_none <= !serial_more & serial_out == 3'(turn_s[0]);
        serial_room <= serial_out < 3'd3 + 3'(turn_s[0]) - 3'(serial_more);
        if (v_starts_serial | acc_push) serial_acc <= acc_push;

        quiet <= all_done & !busy ? quiet + 5'd1 : '0;
        if (&quiet & !restart) running <= 1'b0;
        if (start) running <= 1'b1;
        for (int g = 0; g < 7; g++) error[g] <= error[g] | gen_error[g];
        error[4] <= error[4] | gen_error[4] | (v_due & v_bad);
        error[5] <= error[5] | gen_error[5] | (u_due & u_bad);
        error[6] <= error[6] | gen_error[6] | (c_due & c_bad);
        if (reset | restart) begin
            v_wait <= '0;
            v_open <= 1'b0;
            folded <= 1'b0;
            later_banks <= '0;
            switch_wait <= '0;
            second_waits <= 1'b0;
            second_now <= 1'b0;
            v_fetch <= 1'b0;
            u_fetch <= 1'b0;
            slot <= '0;
            turn_v <= '0;
            turn_s <= '0;
            serial_out <= '0;
            {serial_none, serial_room} <= '1;
            quiet <= '0;
        end
        if (reset) begin
            error <= '0;
            running <= 1'b0;
        end
    end
    assign done = !running & !start;
    assign busy = v_open | turn_v != 0 | turn_s != 0 | slot != 0 | second_waits | second_now | !mxm_idle | text_busy | folded | func_busy;

    // -- the stores ------------------------------------------------------------------------------------------------------------------
    logic [3:0][255:0] q, slice, wr_data;
    logic [3:0] wr;
    logic [3:0][9:0] wr_word;
    logic [3:0][9:0] m_from;
    logic [3:0][2:0] m_slice;
    logic [3:0][7:0] m_word;
    for (genvar g = 0; g < 4; g++) begin : g_refs
        assign m_from[g] = m_event[g][9:0];
        assign m_slice[g] = m_event[g][22:20];
        assign m_word[g] = m_event[g][19:12];
    end
    tang_store u_store (.clk, .reset, .rd_banks({x_go ? x_banks : iw_go ? iw_banks : 4'd0, (v_can & !v_start ? 4'd0 : v_reads)}),
                        .rd_group({rd_group, v_group}), .put(m_put), .put_bank(m_bank), .put_from(m_from),
                        .at_slice(m_slice), .at_word(m_word), .q, .slice, .wr, .wr_word, .wr_data);

    // -- what the shared port read, in clock 5
    logic x_iw4, x_abc4, x_text4, x_send4;
    logic x_iw5, x_abc5, x_text5, x_send5;
    logic [1:0] x_first4;
    delay #(.W(6), .N(4)) u_x_tag (.clk, .d({iw_go, go_u & u_abc_can, (x_second & second_fits) | fetch_go, go_c,
                                             rd_group[10:9] + rd_group[4:3]}), .q({x_iw4, x_abc4, x_text4, x_send4, x_first4}));
    logic [1:0][255:0] pair;
    logic x_sxm4;
    logic [255:0] first, next, to_switch;                                          // to_switch: held for the switch unit
    delay #(.W(1), .N(4)) u_x_sxm (.clk, .d(go_u & u_switch), .q(x_sxm4));
    mux4 #(.W(256)) u_first (.x(q), .s(x_first4), .y(first));
    mux4 #(.W(256)) u_next (.x(q), .s(x_first4 + 2'd1), .y(next));
    always_ff @(posedge clk) begin
        if (x_sxm4) to_switch <= first;
        pair[0] <= first;
        pair[1] <= next;
        x_iw5 <= x_iw4 & !reset & !restart;
        x_abc5 <= x_abc4 & !reset & !restart;
        x_text5 <= x_text4 & !reset & !restart;
        x_send5 <= x_send4 & !reset & !restart;
    end

    // -- the units -------------------------------------------------------------------------------------------------------------------
    logic [3:0][255:0] lanes, serial;
    logic acc_valid;
    logic [4:0] acc_lane;
    logic [31:0] acc_value;
    logic [1:0] acc_rots[4];                                                 // bank of the first plane of the sums on their way
    logic [1:0] acc_wp, acc_rp;
    always_ff @(posedge clk) begin
        if (acc_push) acc_rots[acc_wp] <= ud[10:9] + ud[4:3];
        if (acc_push) acc_wp <= acc_wp + 2'd1;
        if (acc_valid & &acc_lane) acc_rp <= acc_rp + 2'd1;
        if (reset | restart) {acc_wp, acc_rp} <= '0;
    end
    tang_vxm u_vxm (.clk, .reset(reset | restart), .start(v_start), .kind(v_kind), .fn(v_fn), .t(v_t), .d(v_d),
                    .rot_a(va[10:9] + va[4:3]), .rot_b(vb[10:9] + vb[4:3]), .rot_m(vm[10:9] + vm[4:3]),
                    .rot_d(vd[10:9] + vd[4:3]), .acc_rot(acc_rots[acc_rp]), .q,
                    .acc_valid, .acc_lane, .acc_value, .lanes, .serial, .fold_done, .busy(func_busy));
    tang_mxm u_mxm (.clk, .reset(reset | restart), .advance, .iw_push, .iw_group(us), .iw_room, .iw_overdue, .iw_pending,
                    .iw_read(iw_group), .iw_take(iw_go), .abc_push(go_u & u_abc_can), .abc_open_t, .abc_open_n, .w_valid(x_iw5),
                    .x_valid(x_abc5), .pair, .acc_ready, .acc_push, .acc_add(u_param[1]), .acc_index(u_param[0]), .acc_valid, .acc_lane,
                    .acc_value, .idle(mxm_idle));
    logic [255:0] switched;
    tang_sxm u_sxm (.clk, .reset(reset | restart), .start(go_u & u_switch), .op(u_op), .param(u_param), .x(to_switch), .r(switched));

    // -- the host FIFOs --------------------------------------------------------------------------------------------------------------
    (* ram_style = "block", syn_ramstyle = "block_ram" *) logic [255:0] egress[512];
    logic [8:0] in_wp, in_rp, out_wp, out_rp;
    logic [9:0] in_level;
    logic rx7;
    logic [255:0] in2;
    logic in_put, in_put1;
    assign in_ready = !in_level[9];
    assign in_put = in_valid & in_ready;
    assign in_taken = rx7;
    delay #(.W(1), .N(7)) u_rx (.clk, .d(rx_go & !reset), .q(rx7));
    ram_sdp #(.W(256), .A(9)) u_ingress (.clk, .we(in_put), .wa(in_wp), .d(in_data), .ra(in_rp), .q(in2));
    always_ff @(posedge clk) begin
        if (in_put) in_wp <= in_wp + 9'd1;
        if (rx7) in_rp <= in_rp + 9'd1;
        in_put1 <= in_put;
        in_level <= in_level + 10'(in_put) - 10'(rx7);
        ingress_have <= ingress_have + 10'(in_put1) - 10'(rx_go);
        ingress_some <= in_put1 | ingress_have > 1 | (ingress_have == 1 & !rx_go);
        if (reset) begin
            in_wp <= '0;
            in_rp <= '0;
            in_level <= '0;
            ingress_have <= '0;
            ingress_some <= 1'b0;
            in_put1 <= 1'b0;
        end
    end
    // egress_used counts from the start of the send, so that the vector on its way has a place
    logic out_pop, out_read, out_coming;
    logic [8:0] out_have;
    logic [255:0] out_ram;
    always_ff @(posedge clk) egress_room <= egress_used < 10'd500;           // twelve places in reserve
    assign out_pop = out_valid & out_ready;
    assign out_read = out_have != 0 & !out_coming & (!out_valid | out_pop);
    always_ff @(posedge clk) begin
        if (x_send5) egress[out_wp] <= pair[0];
        if (x_send5) out_wp <= out_wp + 9'd1;
        egress_used <= egress_used + 10'(go_c) - 10'(out_pop);
        out_have <= out_have + 9'(x_send5) - 9'(out_read);
        out_coming <= out_read;
        if (out_read) out_rp <= out_rp + 9'd1;
        out_ram <= egress[out_rp];
        if (out_pop) out_valid <= 1'b0;
        if (out_coming) begin
            out_valid <= 1'b1;
            out_data <= out_ram;
        end
        if (reset) begin
            out_wp <= '0;
            out_rp <= '0;
            out_have <= '0;
            egress_used <= '0;
            out_coming <= 1'b0;
            out_valid <= 1'b0;
        end
    end

    // -- fetched text: two vectors of eight units, one unit per clock ------------------------------------------------------------------
    logic [1:0][255:0] text;
    logic [1:0] text_have;
    logic [3:0] text_at;
    logic [31:0] text_now;
    assign text_now = text[text_at[3]][{text_at[2:0], 5'b0}+:32];
    always_ff @(posedge clk) begin
        if (fetch_go) begin
            text_busy <= 1'b1;
            text_have <= '0;
            text_at <= '0;
            text_unit_queues <= pick_u;
            text_queue <= pick_u ? u_queue : v_queue;
        end
        if (x_text5) begin
            text[text_have != 0] <= pair[0];
            text_have <= text_have + 2'd1;
        end
        text_valid <= 1'b0;
        text_end <= 1'b0;
        if (text_busy & text_have > {1'b0, text_at[3]}) begin
            text_valid <= !(&text_now);
            text_unit <= text_now;
            text_at <= text_at + 4'd1;
            if (&text_at) begin
                text_end <= 1'b1;
                text_busy <= 1'b0;
            end
        end
        if (reset | restart) begin
            text_busy <= 1'b0;
            text_valid <= 1'b0;
            text_end <= 1'b0;
            text_have <= '0;
        end
    end

    // -- results into the stream registers ------------------------------------------------------------------------------------------------
    // the destinations of the lane and serial results, oldest first, one clock before the write
    logic [14:0] lane_to[8], serial_to[4];
    logic [2:0] lane_wp, lane_rp;
    logic [1:0] serial_wp, serial_rp;
    logic [14:0] to;
    logic [3:0][9:0] to_word;
    assign to = turn_v[1] ? lane_to[lane_rp] : serial_to[serial_rp];
    always_ff @(posedge clk) begin
        if (v_start & v_kind == LANES) begin
            lane_to[lane_wp] <= vd;
            lane_wp <= lane_wp + 3'd1;
        end
        if (v_starts_serial | acc_push | fold_out) begin
            serial_to[serial_wp] <= acc_push ? ud : vd;
            serial_wp <= serial_wp + 2'd1;
        end
        if (turn_v[1]) lane_rp <= lane_rp + 3'd1;
        if (turn_s[1]) serial_rp <= serial_rp + 2'd1;
        for (int b = 0; b < 4; b++) to_word[b] <= word(2'(b), to);
        if (reset | restart) begin
            lane_wp <= '0;
            lane_rp <= '0;
            serial_wp <= '0;
            serial_rp <= '0;
        end
    end

    // the switch unit's result or the host's vector
    logic x_writes9;
    logic [255:0] common;
    delay #(.W(1), .N(9)) u_common (.clk, .d(x_writes), .q(x_writes9));
    always_ff @(posedge clk) common <= x_writes9 ? switched : in2;

    // the bank's write: a slice group, the common register, or lane or serial results
    for (genvar b = 0; b < 4; b++) begin : g_write
        logic [14:0] c, c9;                                                  // {used, common register, slice group, word}
        logic [2:0] from;
        logic [9:0] at;
        logic common10;
        logic [255:0] data;
        mux8 #(.W(256)) u_data (.x({serial[b], serial[b], lanes[b], common, slice}), .s(from), .y(data));
        always_comb begin
            c = '0;
            if (x_go & x_writes & ud_banks[b]) c = {1'b1, 1'b1, 3'd0, word(2'(b), ud)};
            if (rx_go & cg_banks[b]) c = {1'b1, 1'b1, 3'd0, word(2'(b), cg)};
            for (int g = 0; g < 4; g++) if (m_get[g] & m_wr[g][b]) c = {1'b1, 1'b0, 3'(g), m_from[g]};
        end
        delay #(.W(15), .N(W_COMMON - 1)) u_c (.clk, .d(c), .q(c9));
        always_ff @(posedge clk) begin
            common10 <= c9[14];
            at <= c9[9:0];
            from <= c9[14] ? {c9[13], c9[13] ? 2'd0 : c9[11:10]} : turn_v[1] ? 3'd5 : 3'd6;
            wr[b] <= slot[b][0] & !reset;
            wr_word[b] <= common10 ? at : to_word[b];
            wr_data[b] <= data;
        end
    end

`ifdef TANG_CHECK
`include "reuse_check.svh"
`endif
endmodule
