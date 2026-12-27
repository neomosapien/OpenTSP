// SPDX-License-Identifier: Apache-2.0
// The events of one queue generator, in time order, as the issue stage sees them. Each entry waits `w` cycles after the one before.
// `due` holds while the first entry is an event of the current cycle; `ok` says that the cycle may end once that event is taken.

module event_head #(
    parameter int W = 32,
    parameter int DEPTH = 16
) (
    input  logic         clk,
    input  logic         restart,
    input  logic         in_valid,
    input  logic [1:0]   in_kind,
    input  logic [3:0]   in_wait,
    input  logic [W-1:0] in_data,
    output logic         in_ready,
    output logic         due,
    output logic [W-1:0] data,
    input  logic         take,                           // the event is issued
    output logic         ok,
    output logic         done,                           // no event will follow
    input  logic         advance                         // the cycle ends
);
`include "tang.svh"
    localparam int A = $clog2(DEPTH);
    logic [W+5:0] fifo[DEPTH];
    logic [A:0] wp, rp;
    logic [A:0] fill;
    assign fill = wp - rp;
    always_ff @(posedge clk) in_ready <= fill < (A + 1)'(DEPTH - 4);         // up to four entries are on their way
    logic [W+5:0] f;
    assign f = fifo[rp[A-1:0]];

    // The entry after the first one, and the first one. A wait at the head joins the entry behind it, so that the FIFO moves
    // without knowing whether the cycle ends.
    logic n_valid, h_valid;
    logic [1:0] n_kind, h_kind;
    logic [3:0] n_wait;
    logic [4:0] count, total;                            // cycles until the head is due; with the next entry's
    logic [W-1:0] n_data;
    logic n_zero, zero;                                  // the wait of the next entry, and of the head, is zero
    assign done = h_valid & h_kind == END;
    logic follow;                                        // the entry after the first may start waiting now
    assign follow = n_valid & (!n_zero | n_kind == END);
    assign ok = h_valid & (h_kind == END | !zero | (follow & take));

    logic shift, pull;
    assign shift = n_valid & (!h_valid | take | (h_kind == WAIT & !count[4]));
    assign pull = fill != 0 & (!n_valid | shift);
    assign total = count + {1'b0, n_wait};               // the head's count is zero when it is taken
    // the head's next state, if the cycle ends (a) and if it does not (b): `advance` comes last
    logic [4:0] count_a, count_b;
    logic zero_a, zero_b, due_a, due_b, event_next;
    assign event_next = shift ? n_kind == EVENT : h_valid & h_kind == EVENT & !take;
    always_comb begin
        count_b = shift ? total : count;
        zero_b = shift ? total == 0 : zero;
        count_a = shift ? total - 5'd1 : zero ? count : count - 5'd1;
        zero_a = shift ? total == 1 : zero | count == 1;
        due_a = event_next & zero_a;
        due_b = event_next & zero_b;
    end
    always_ff @(posedge clk) begin
        if (in_valid) fifo[wp[A-1:0]] <= {in_kind, in_wait, in_data};
        if (in_valid) wp <= wp + 1'b1;
        if (pull) begin
            {n_kind, n_wait, n_data} <= f;
            n_zero <= f[W+3:W] == 0;
            rp <= rp + 1'b1;
        end
        if (pull) n_valid <= 1'b1;
        else if (shift) n_valid <= 1'b0;
        if (!h_valid | h_kind == WAIT | take) data <= n_data;
        if (shift) begin
            h_valid <= 1'b1;
            h_kind <= n_kind;
        end else if (take) h_valid <= 1'b0;
        count <= advance ? count_a : count_b;
        zero <= advance ? zero_a : zero_b;
        due <= advance ? due_a : due_b;
        if (restart) begin
            wp <= '0;
            rp <= '0;
            n_valid <= 1'b0;
            h_valid <= 1'b0;
            due <= 1'b0;
            count <= '0;
            zero <= 1'b1;
        end
    end
endmodule
