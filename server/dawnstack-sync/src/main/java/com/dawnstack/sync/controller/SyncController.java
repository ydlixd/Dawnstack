package com.dawnstack.sync.controller;

import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import com.dawnstack.sync.dto.SyncDtos.PullResponse;
import com.dawnstack.sync.dto.SyncDtos.PushRequest;
import com.dawnstack.sync.dto.SyncDtos.PushResponse;
import com.dawnstack.sync.service.SyncService;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/sync")
public class SyncController {

    private final SyncService syncService;

    public SyncController(SyncService syncService) {
        this.syncService = syncService;
    }

    @PostMapping("/push")
    public Result<PushResponse> push(@Valid @RequestBody PushRequest req) {
        return Result.ok(syncService.push(CurrentUser.id(), req));
    }

    @GetMapping("/pull")
    public Result<PullResponse> pull(@RequestParam(defaultValue = "0") long since,
                                     @RequestParam(required = false) String deviceId) {
        return Result.ok(syncService.pull(CurrentUser.id(), Math.max(0, since)));
    }
}
