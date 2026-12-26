package com.dawnstack.share.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

@Data
@TableName("qs_team_kb_doc")
public class TeamKbDoc {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long teamId;
    private String title;
    private String content;
    private String tags;
    private Long createdBy;
    private OffsetDateTime createdAt;
    private OffsetDateTime updatedAt;
}
