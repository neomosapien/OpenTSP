// SPDX-License-Identifier: Apache-2.0
// The Tang Mega 138K Pro Dock: Gowin's PLL and DDR3 controller around tang_board. All logic runs on the controller's user clock,
// a quarter of the memory clock: 100 MHz at DDR3-800. The two Gowin modules are generated locally (docs/fpga-prototype-board.md).

module tang138k_top (
    input  wire         sys_clk,                         // 50 MHz
    input  wire         rst_n,                           // a button
    input  wire         uart_rx,
    output wire         uart_tx,
    output wire [5:0]   led,                             // lit when low
    output wire [14:0]  ddr_addr,
    output wire [2:0]   ddr_bank,
    output wire         ddr_cs, ddr_ras, ddr_cas, ddr_we, ddr_ck, ddr_ck_n, ddr_cke, ddr_odt, ddr_reset_n,
    output wire [3:0]   ddr_dm,
    inout  wire [31:0]  ddr_dq,
    inout  wire [3:0]   ddr_dqs, ddr_dqs_n
);
    wire clk100, memory_clk, pll_lock, pll_stop, clk;
    Gowin_PLL u_pll (.lock(pll_lock), .clkout0(), .clkout1(clk100), .clkout2(memory_clk), .clkin(sys_clk), .reset(~rst_n), .enclk0(1'b1),
                     .enclk1(1'b1), .enclk2(pll_stop));

    // -- the memory port. A command goes to the controller when it takes both the command and, for a write, the data.
    logic mem_present, mem_valid, mem_ready, mem_write, mem_got;
    logic [24:0] mem_address;
    logic [255:0] mem_data, mem_got_data;
    logic [31:0] mem_bytes;
    wire cmd_ready, data_ready, calibrated;
    wire rd_valid;
    wire [255:0] rd_data;
    assign mem_ready = cmd_ready & (data_ready | ~mem_write) & mem_present;
    DDR3_Memory_Interface_Top u_ddr3 (
        .memory_clk, .pll_stop, .clk(clk100), .rst_n, .pll_lock, .clk_out(clk), .ddr_rst(), .init_calib_complete(calibrated),
        .cmd_ready, .cmd({2'b00, ~mem_write}), .cmd_en(mem_valid & mem_ready), .addr({1'b0, mem_address, 3'b000}),
        .wr_data_rdy(data_ready), .wr_data(mem_data), .wr_data_en(mem_valid & mem_ready & mem_write),
        .wr_data_end(mem_valid & mem_ready & mem_write), .wr_data_mask(~mem_bytes),
        .rd_data, .rd_data_valid(rd_valid), .rd_data_end(), .sr_req(1'b0), .ref_req(1'b0), .sr_ack(), .ref_ack(), .burst(1'b0),
        .O_ddr_addr(ddr_addr), .O_ddr_ba(ddr_bank), .O_ddr_cs_n(ddr_cs), .O_ddr_ras_n(ddr_ras), .O_ddr_cas_n(ddr_cas), .O_ddr_we_n(ddr_we),
        .O_ddr_clk(ddr_ck), .O_ddr_clk_n(ddr_ck_n), .O_ddr_cke(ddr_cke), .O_ddr_odt(ddr_odt), .O_ddr_reset_n(ddr_reset_n),
        .O_ddr_dqm(ddr_dm), .IO_ddr_dq(ddr_dq), .IO_ddr_dqs(ddr_dqs), .IO_ddr_dqs_n(ddr_dqs_n));
    always_ff @(posedge clk) begin
        mem_got <= rd_valid;
        mem_got_data <= rd_data;
    end

    // -- reset until the memory is trained, released in step with the clock
    logic [3:0] settle;
    logic reset;
    always_ff @(posedge clk or negedge rst_n)
        if (!rst_n) settle <= '0;
        else settle <= {settle[2:0], calibrated};
    always_ff @(posedge clk) begin
        reset <= !settle[3];
        mem_present <= settle[3];
    end

    logic [3:0] lights;
    tang_board #(.DIVISOR(33)) u_board (.clk, .reset, .rx(uart_rx), .tx(uart_tx), .lights, .mem_present, .mem_valid, .mem_ready, .mem_write,
                                        .mem_address, .mem_data, .mem_bytes, .mem_got, .mem_got_data);

    // memory ready, booted, running, error, and a heartbeat
    logic [26:0] beat;
    always_ff @(posedge clk) beat <= beat + 27'd1;
    assign led = ~{1'b0, beat[26], lights[3], lights[2], lights[1], lights[0]};
endmodule
