// SPDX-License-Identifier: Apache-2.0
// The instruction text of a group of queues: 128 units of 32 bits per queue, twice, so that the next stage loads while one runs.
// A reader streams the units of one queue, one per clock after two clocks of latency.

module iq_store #(
    parameter int NQ = 6,
    parameter int QB = $clog2(NQ)
) (
    input  logic          clk,
    input  logic          reset,
    input  logic          restart,                       // the loaded side becomes the running side
    // the next stage's text; waits while fetched text arrives
    input  logic          load_valid,
    input  logic [QB-1:0] load_queue,
    input  logic [31:0]   load_unit,
    output logic          load_ready,
    // text fetched by the running stage
    input  logic          text_valid,
    input  logic [QB-1:0] text_queue,
    input  logic [31:0]   text_unit,
    // the reader: `open` starts at unit `at` of `queue`; `take` consumes the offered unit
    input  logic          open,
    input  logic [QB-1:0] queue,
    input  logic [7:0]    at,
    output logic          unit_valid,
    output logic [31:0]   unit_data,
    output logic          none_left,                     // everything written so far has been taken
    input  logic          take,
    output logic [NQ-1:0][7:0] written                   // units written to the running side, modulo 256
);
    (* ram_style = "block", syn_ramstyle = "block_ram" *) logic [31:0] mem[(2 << QB) * 128];
    logic side;
    logic [NQ-1:0][7:0] loaded;
    logic we;
    logic [QB+7:0] wa;
    logic [31:0] wd;
    assign load_ready = !text_valid;
    always_comb begin
        we = text_valid | load_valid;
        wa = text_valid ? {side, text_queue, written[text_queue][6:0]} : {!side, load_queue, loaded[load_queue][6:0]};
        wd = text_valid ? text_unit : load_unit;
    end
    always_ff @(posedge clk) begin
        if (we) mem[wa] <= wd;
        if (text_valid) written[text_queue] <= written[text_queue] + 8'd1;
        else if (load_valid) loaded[load_queue] <= loaded[load_queue] + 8'd1;
        if (restart) begin
            side <= !side;
            written <= loaded;
            loaded <= '0;
        end
        if (reset) begin
            side <= 1'b0;
            written <= '0;
            loaded <= '0;
        end
    end

    // Two units may be on their way when the consumer stops, so four registers catch them.
    logic [QB-1:0] q;
    logic [7:0] next, taken;
    logic [1:0] coming;                                  // reads in the RAM's two stages
    logic [31:0] ram, out;
    logic [3:0][31:0] fifo;
    logic [2:0] count;
    logic issue;
    logic [2:0] room;
    assign room = count + 3'(coming[0]) + 3'(coming[1]);                     // without `take`, which is known late
    assign issue = next != written[q] & room < 4 & !open;
    assign unit_valid = count != 0;
    assign unit_data = fifo[0];
    assign none_left = taken == written[q];
    logic [2:0] after;
    assign after = count - 3'(take);
    always_ff @(posedge clk) begin
        ram <= mem[{side, q, next[6:0]}];
        out <= ram;
        coming <= {coming[0], issue};
        if (issue) next <= next + 8'd1;
        if (take) begin
            taken <= taken + 8'd1;
            fifo <= {32'b0, fifo[3:1]};
        end
        if (coming[1]) fifo[after[1:0]] <= out;
        count <= after + 3'(coming[1]);
        if (open) begin
            q <= queue;
            next <= at;
            taken <= at;
            coming <= '0;
            count <= '0;
        end
    end
endmodule
