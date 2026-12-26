package com.dawnstack.common.model;

import org.slf4j.MDC;

/** 统一响应体：{ code, message, data, traceId }，code=0 表示成功。 */
public record Result<T>(int code, String message, T data, String traceId) {

    public static <T> Result<T> ok(T data) {
        return new Result<>(0, "ok", data, MDC.get("traceId"));
    }

    public static Result<Void> ok() {
        return ok(null);
    }

    public static <T> Result<T> error(int code, String message) {
        return new Result<>(code, message, null, MDC.get("traceId"));
    }
}
