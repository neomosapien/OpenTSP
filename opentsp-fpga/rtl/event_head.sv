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

    // the entry after the first one, and the first one
    logic n_valid, h_valid;
    logic [1:0] n_kind, h_kind;
    logic [3:0] n_wait, count;
    logic [W-1:0] n_data;
    logic zero, n_zero, n_one;                           // the wait is over; the next entry's wait is zero, one
    assign done = h_valid & h_kind == END;
    logic follow;                                        // the entry after the first may start waiting now
    assign follow = n_valid & (!n_zero | n_kind == END);
    assign ok = h_valid & (h_kind == END | !zero | (follow & (h_kind == WAIT | take)));

    logic shift, pull;
    assign shift = !h_valid ? n_valid : zero & n_valid & (h_kind == EVENT ? take : h_kind == WAIT & advance);
    assign pull = fill != 0 & (!n_valid | shift);
    always_ff @(posedge clk) begin
        if (in_valid) fifo[wp[A-1:0]] <= {in_kind, in_wait, in_data};
        if (in_valid) wp <= wp + 1'b1;
        if (pull) begin
            {n_kind, n_wait, n_data} <= f;
            n_zero <= f[W+3:W] == 0;
            n_one <= f[W+3:W] == 1;
            rp <= rp + 1'b1;
        end
        if (pull) n_valid <= 1'b1;
        else if (shift) n_valid <= 1'b0;
        if (shift) begin
            h_valid <= 1'b1;
            h_kind <= n_kind;
            count <= advance ? n_wait - 4'd1 : n_wait;
            zero <= advance ? n_one : n_zero;
            due <= n_kind == EVENT & (advance ? n_one : n_zero);
        end else begin
            if (take) {h_valid, due} <= '0;
            if (advance & !zero) begin
                count <= count - 4'd1;
                zero <= count == 1;
                due <= h_valid & h_kind == EVENT & count == 1;
            end
        end
        if (!h_valid | h_kind != EVENT | take) data <= n_data;               // early, so that `advance` need not reach every bit
        if (restart) begin
            wp <= '0;
            rp <= '0;
            n_valid <= 1'b0;
            h_valid <= 1'b0;
            due <= 1'b0;
        end
    end
endmodule
