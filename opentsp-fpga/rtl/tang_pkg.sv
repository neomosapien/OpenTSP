// SPDX-License-Identifier: Apache-2.0
// The constants of the tang138k profile that the RTL uses. tests/test_rtl.py compares them with config/tang138k.json.

package tang_pkg;
    // cycles from the dispatch of an instruction to the commit of its result
    localparam int D_MEM = 10, D_VXM = 20, D_FUNC = 60, D_SXM = 16, D_CROSS = 12, D_C2C = 2, D_ABC = 24, D_ACC = 46, D_FETCH = 16;

    // stream register gaps, counted downstream on each row
    localparam int GAP_VXM = 21, GAP_MXM_IN = 43, GAP_ACC = 2, GAP_DST = 39, GAP_TURN_IN = 40, GAP_TURN_OUT = 4, GAP_TX = 38, GAP_RX = 5;
    localparam int GAP_MEM_UP = 18, GAP_MEM_DOWN = 24;

    localparam int T = 20;                               // bits of a cycle number within a stage

    // What a queue generator says about its next entry.
    localparam logic [1:0] WAIT = 0, EVENT = 1, END = 2;

    // Where the value written to a stream register bank comes from; 0 to 3 are the SRAM groups.
    localparam logic [2:0] FROM_VXM = 4, FROM_HOLD = 5, FROM_SXM = 6, FROM_RX = 7;

    // Stream register banks and words. A value keeps its diagonal d = gap - cycle while it flows, so it stays in one word:
    // bank (stream + d) mod 4, word {row, stream, d / 4}. For a group of `width` streams from s, bank b holds stream s + k with
    // k = b - s - d. The result is {used, word} for bank b.
    function automatic logic [10:0] bank_word(input logic [1:0] b, input logic row, input logic [4:0] s, input logic [5:0] d,
                                              input logic [2:0] width);
        logic [1:0] k;
        k = b - s[1:0] - d[1:0];
        bank_word = {{1'b0, k} < width, row, s + 5'(k), d[5:2]};
    endfunction
endpackage
