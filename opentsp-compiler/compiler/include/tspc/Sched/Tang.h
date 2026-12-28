// SPDX-License-Identifier: Apache-2.0
#ifndef TSPC_SCHED_TANG_H
#define TSPC_SCHED_TANG_H

#include "mlir/IR/BuiltinOps.h"

namespace tspc::sched {
/// Map a verified IR-1 program to the single-chip DMA/streaming ABI.
/// The normal resident-memory scheduler is not legal on this target.
int compileTang(mlir::ModuleOp module, llvm::StringRef literals,
                llvm::StringRef plan, bool optimize);
} // namespace tspc::sched

#endif
