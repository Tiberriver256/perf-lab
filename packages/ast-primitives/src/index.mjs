export {
  getFileTypeChecker,
  isBufferOrTypedArrayType,
  isFixedTupleType,
  isInMemoryMapOrSearchParamsType,
  isIndexedDbType,
  isRegExpType,
  isStringType,
  resolveIdentifierOrigin,
  withTypeContext,
} from "./type-context.mjs";

export {
  classifyLoopInduction,
  collectBindingNames,
  collectLoopLocalNames,
  estimateStaticNumberRange,
  getRootIdentifierName,
  hasObjectArgStringProp,
  hasUncaughtAwaitSameFn,
  isAmortizedQueueCompactionSplice,
  isBitmaskShiftIndexUse,
  isDynamicImportEvalCall,
  isForOfElementBoundedSmallArray,
  isImportedBindingUsedUnconditionallyAtTopLevel,
  isInsideCatchClause,
  isInsideOneShotLatch,
  isLocalEmptyObjectLiteral,
  isLoopNode,
  isNonReactJsxFile,
  isNullOrPrimitiveNarrowed,
  isOnlyInLoopHeaderIterable,
  isPlainValueOrFallbackExpr,
  isReadBeforeWriteInLoop,
  isRootBoundInLoop,
  isUninvokedPreparedStmtProp,
  isUsingDisposableBinding,
  postDominatesLoopExit,
  unwrapExpr,
} from "./cfg-scope.mjs";

export {
  analyzeClassMapLifecycle,
  createsStyleTag,
  inspectFileImportsAndClasses,
  isBomStripStatement,
  isBoundedStringProducer,
  isFullBufferPartitionMapFn,
  isIndexedDbAccessExpr,
  isInteractiveCliCommandFile,
  isVarint64DecodeLoop,
} from "./runtime-context.mjs";

export { getFileCallGraph, hasAstUnsubscribeOrDispose } from "./call-graph.mjs";
