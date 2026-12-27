// SPDX-License-Identifier: Apache-2.0
// The queues of the functional units other than MEM: their text becomes a stream of instructions in time order, one per clock,
// ahead of the machine's own cycle counter.
//
// The decoder turns an instruction, or a Repeat of the last one, into a run: `left` issues, `gap` cycles apart. Every queue has
// one active run and one waiting run. Text that an Ifetch brings may be used D_FETCH + 1 cycles after the Ifetch: local time stops
// there until the text is in.
//
// Supported: NOP, Repeat, Ifetch and the unit's own instructions, one instruction per parcel.

module unit_queues #(
    parameter int NQ = 16,
    parameter int QB = $clog2(NQ)
) (
    input  logic          clk,
    input  logic          reset,
    input  logic          restart,
    input  logic          load_valid,
    input  logic [QB-1:0] load_queue,
    input  logic [31:0]   load_unit,
    output logic          load_ready,
    input  logic          text_valid,
    input  logic [QB-1:0] text_queue,
    input  logic [31:0]   text_unit,
    input  logic          text_end,                      // with the last unit of a fetch, padding or not
    // one entry per clock: kind, cycles since the entry before, and for an instruction: cycle, queue, the 64-bit word (one unit: high)
    output logic          out_valid,
    output logic [1:0]    out_kind,
    output logic [3:0]    out_wait,
    output logic [QB+69:0] out_data,
    input  logic          out_ready,
    output logic          error
);
`include "tang.svh"
    // -- the text
    logic open, u_valid, none_left, take;
    logic [QB-1:0] open_q, q;
    logic [7:0] open_at;
    logic [31:0] u;
    logic [NQ-1:0][7:0] written;
    iq_store #(.NQ(NQ)) u_iq (.clk, .reset, .restart, .load_valid, .load_queue, .load_unit, .load_ready, .text_valid, .text_queue, .text_unit,
                              .open, .queue(open_q), .at(open_at), .unit_valid(u_valid), .unit_data(u), .none_left, .take, .written);

    // -- per queue
    logic [NQ-1:0] active, waiting, side, burst, due;                        // burst: the run issues every cycle
    logic [NQ-1:0][T-1:0] at;                                                // cycle of the next issue
    logic [T-1:0] w_at[1 << QB];                                             // of the waiting run's first
    logic [NQ-1:0] first;                                                    // the run has not issued yet
    logic [NQ-1:0] single, w_single, near, w_near, w_burst;                  // one issue left; gap below 4
    logic [NQ-1:0] fetch, w_fetch;                                           // the run is an Ifetch
    logic [NQ-1:0] fetching;                                                 // text is on its way
    logic [NQ-1:0] every;                                                    // the run's gap is one cycle
    logic text_ended;
    logic [QB-1:0] text_last;
    logic [NQ-1:0][4:0] patience;                                            // cycles until it may be needed

    // -- the decoder
    logic [NQ-1:0][7:0] rd;
    logic [NQ-1:0] blocked;
    logic [NQ-1:0] want;
    logic [4*T-1:0] context_[1 << QB];                                       // last dispatch, NOPs, free from, last issue
    logic [NQ-1:0] fresh;                                                    // no context yet
    logic busy;
    logic [T-1:0] t_last, nops, t_free, t_issue;
    typedef enum logic [2:0] {READ, LOW, DISPATCH, EMIT, REPEAT1, REPEAT2, REPEAT3} state_t;
    state_t state;
    logic [31:0] high, low;
    logic [T-1:0] c;                                                         // dispatch cycle
    logic [T-1:0] r_at;
    logic [11:0] r_n;
    logic [4:0] r_gap;
    logic [T-1:0] r_span;

    logic [NQ-1:0] behind;                                                   // there is text to read; a clock late
    for (genvar i = 0; i < NQ; i++) begin : g_want
        assign want[i] = behind[i] & !(blocked[i] & waiting[i]);
    end
    logic [QB-1:0] pick;
    logic any_want, start;
    always_comb begin
        pick = '0;
        any_want = 1'b0;
        for (int i = NQ - 1; i >= 0; i--)
            if (want[i]) begin
                pick = QB'(i);
                any_want = 1'b1;
            end
    end
    assign start = !busy & any_want;
    assign open = start;
    assign open_q = pick;
    assign open_at = rd[pick];

    logic is_nop, is_repeat, is_wide, is_fetch;
    assign is_nop = u[30:16] == 0;
    assign is_repeat = high[30:22] == 9'd3;
    assign is_fetch = high[30:22] == 9'd4;
    assign is_wide = u[30:28] == 1 | u[30:28] == 2 | u[30:28] == 4;

    logic stuck, emit;
    assign stuck = state == READ & u_valid & !is_nop & waiting[q];           // the waiting place is taken
    assign take = busy & u_valid & (state == READ ? !stuck : state == LOW);
    assign emit = state == EMIT | state == REPEAT3;

    // -- the runs: {queue, side}
    logic [63:0] words[2 << QB];
    logic [16:0] counts[2 << QB];                                            // issues, gap
    logic [16:0] running_counts[1 << QB];                                    // the same after the first issue: issues left
    logic [16:0] count1;

    // -- local time
    logic [T-1:0] now, now1;
    logic running, any_due, more, soon0, issue, advance, unknown, filler, finished, closing, hold, late;
    logic [QB-1:0] q0, q1;
    logic [3:0] since;
    logic v1;
    logic [NQ-1:0] rest, limit, idle, text_left, soon, grant;
    logic [3:0] q0_wide;
    pick #(.N(NQ)) u_due (.v(due), .d(soon), .any(any_due), .more, .index(q0_wide), .first(grant), .y(soon0));
    assign q0 = QB'(q0_wide);
    assign issue = any_due & out_ready;
    // one waiting run at a time becomes active, in the clock after it is chosen
    logic [NQ-1:0] idle_waiting;
    logic [QB-1:0] qa;
    logic [3:0] qa_next;
    logic activate, any_waiting;
    logic [T-1:0] w_at0;
    assign idle_waiting = ~active & waiting;
    pick #(.N(NQ)) u_waiting (.v(idle_waiting), .d('0), .any(any_waiting), .more(), .index(qa_next), .first(), .y());
    always_ff @(posedge clk) begin
        activate <= any_waiting & !activate & !restart & !reset;
        qa <= QB'(qa_next);
        w_at0 <= w_at[QB'(qa_next)];
    end
    assign rest = due & ~(grant & {NQ{out_ready}});
    for (genvar i = 0; i < NQ; i++) begin : g_limit
        assign idle[i] = !active[i] & !waiting[i];
        assign text_left[i] = behind[i] | (busy & q == QB'(i));
        // after an instruction the queue's next one is not known yet: it is in the text, or it may be close
        assign soon[i] = single[i] ? waiting[i] | text_left[i] : near[i] & !burst[i];
        assign limit[i] = idle[i] & fetching[i] & patience[i] == 0;          // the next cycle may need text that is still missing
    end
    assign late = |limit;
    assign unknown = |idle_waiting | |(idle & text_left) | hold;
    assign finished = !unknown & !busy & active == 0 & fetching == 0 & !v1;
    assign advance = running & !more & !soon0 & !unknown & !late & out_ready;
    // a wait is announced when it gets long, and before a stop: what this generator waits for may need the machine to go on
    assign filler = running & (since == 15 | (late & since != 0)) & !any_due & out_ready;
    assign closing = running & finished & !any_due & out_ready & !filler;
    logic [T-1:0] t1;
    logic [16:0] run0;
    assign run0 = first[q0] ? counts[{q0, side[q0]}] : running_counts[q0];

    logic [T-1:0] c_new;
    assign c_new = t_last + 1'b1 + nops;
    // cycle numbers use all of their bits, so a difference has no sign; a queue is held for less than 2^17 cycles by a Repeat
    logic [T-1:0] over, over_r;
    assign over = c_new - t_free;
    assign over_r = r_at - c;
    always_ff @(posedge clk) begin
        if (start) begin
            busy <= 1'b1;
            q <= pick;
            {t_last, nops, t_free, t_issue} <= fresh[pick] ? {{T{1'b1}}, {T{1'b0}}, {T{1'b0}}, {T{1'b1}}} : context_[pick];
            fresh[pick] <= 1'b0;
            state <= READ;
        end
        case (state)
            READ:
                if (take) begin
                    high <= u;
                    low <= '0;
                    if (is_nop) nops <= nops + T'(u[15:0]);
                    else state <= is_wide ? LOW : DISPATCH;
                end else if (busy & (stuck | none_left)) begin
                    busy <= 1'b0;
                    context_[q] <= {t_last, nops, t_free, t_issue};
                    blocked[q] <= stuck;
                end
            LOW:
                if (take) begin
                    low <= u;
                    state <= DISPATCH;
                end
            DISPATCH: begin
                c <= &over[T-1-:3] ? t_free : c_new;
                nops <= '0;
                state <= is_repeat ? REPEAT1 : EMIT;
            end
            EMIT: begin
                t_last <= c;
                t_issue <= c;
                t_free <= c + 1'b1;
                state <= READ;
            end
            REPEAT1: begin
                t_last <= c;
                r_n <= high[15:4];
                r_gap <= 5'(high[3:0]) + 5'd1;
                r_at <= t_issue + T'(high[3:0]) + 1'b1;
                state <= REPEAT2;
            end
            REPEAT2: begin
                if (over_r[T-1-:3] != 0) r_at <= c;
                r_span <= T'(r_n - 12'd1) * T'(r_gap);
                state <= REPEAT3;
            end
            default: begin                                                   // REPEAT3
                t_issue <= r_at + r_span;
                t_free <= r_at + r_span + 1'b1;
                state <= READ;
            end
        endcase
        if (take) rd[q] <= rd[q] + 8'd1;
        if (emit) begin
            waiting[q] <= 1'b1;
            w_fetch[q] <= state == EMIT & is_fetch;
            if (state == EMIT) begin
                words[{q, !side[q]}] <= {high, low};
                counts[{q, !side[q]}] <= {12'd1, 5'd1};
                w_at[q] <= c;
                w_single[q] <= 1'b1;
                w_near[q] <= 1'b0;
                w_burst[q] <= 1'b0;
            end else begin
                words[{q, !side[q]}] <= words[{q, side[q]}];                 // the last instruction is in the other place
                counts[{q, !side[q]}] <= {r_n, r_gap};
                w_at[q] <= r_at;
                w_single[q] <= r_n == 1;
                w_near[q] <= r_gap < 4;
                w_burst[q] <= r_gap == 1;
            end
        end

        // -- the active runs
        if (activate) begin
            active[qa] <= 1'b1;
            waiting[qa] <= 1'b0;
            side[qa] <= !side[qa];
            first[qa] <= 1'b1;
            single[qa] <= w_single[qa];
            near[qa] <= w_near[qa];
            every[qa] <= w_burst[qa];
            fetch[qa] <= w_fetch[qa];
            burst[qa] <= 1'b0;
        end
        for (int i = 0; i < NQ; i++) begin
            if (v1 & q1 == QB'(i)) at[i] <= t1 + T'(count1[4:0]);
            else if (activate & qa == QB'(i)) at[i] <= w_at0;
            behind[i] <= rd[i] != written[i] | restart;
        end
        if (issue) begin
            if (single[q0]) active[q0] <= 1'b0;
            else begin
                first[q0] <= 1'b0;
                running_counts[q0] <= {run0[16:5] - 12'd1, run0[4:0]};
                single[q0] <= run0[16:5] == 2;
                burst[q0] <= every[q0];
            end
        end
        for (int i = 0; i < NQ; i++) if (advance & patience[i] != 0) patience[i] <= patience[i] - 5'd1;
        if (issue & fetch[q0]) begin
            fetching[q0] <= 1'b1;
            patience[q0] <= 5'(D_FETCH) - 5'(advance);
            if (fetching[q0]) error <= 1'b1;                                         // one fetch at a time
        end
        text_ended <= text_end;                                              // when `behind` shows the text
        text_last <= text_queue;
        if (text_ended) fetching[text_last] <= 1'b0;

        if (reset | restart) begin
            busy <= 1'b0;
            state <= READ;
            rd <= '0;
            blocked <= '0;
            active <= '0;
            waiting <= '0;
            fetching <= '0;
            error <= 1'b0;
            fresh <= '1;
        end
        if (reset) side <= '0;
    end

    logic e_valid;
    logic [1:0] e_kind;
    logic [3:0] e_wait;
    logic [QB-1:0] e_q;
    logic e_side;
    logic [5:0] e_now;
    always_ff @(posedge clk) begin
        v1 <= issue & !single[q0] & !restart;
        hold <= issue & soon0;
        q1 <= q0;
        t1 <= now;
        count1 <= run0;
        if (advance) begin
            now <= now1;
            now1 <= now1 + 1'b1;
        end
        for (int i = 0; i < NQ; i++)
            due[i] <= advance ? active[i] & (at[i] == now1 | (burst[i] & !(grant[i] & single[i]))
                                             | (grant[i] & out_ready & !single[i] & every[i])) : rest[i];
        since <= issue | filler ? 4'(advance) : advance ? since + 4'd1 : since;
        if (reset | restart) begin
            v1 <= 1'b0;
            hold <= 1'b0;
            now <= '1;
            now1 <= '0;
            due <= '0;
            since <= '0;
            running <= restart;
        end
        if (closing) running <= 1'b0;

        e_valid <= (issue | filler | closing) & !restart & !reset;
        e_kind <= issue ? EVENT : filler ? WAIT : END;
        e_wait <= since;
        e_q <= q0;
        e_side <= side[q0];
        e_now <= now[5:0];
        out_valid <= e_valid & !restart & !reset;
        out_kind <= e_kind;
        out_wait <= e_wait;
        out_data <= {e_now, e_q, words[{e_q, e_side}]};
    end
endmodule
