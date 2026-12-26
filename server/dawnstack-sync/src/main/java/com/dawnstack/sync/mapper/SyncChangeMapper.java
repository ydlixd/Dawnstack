package com.dawnstack.sync.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.dawnstack.sync.entity.SyncChange;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface SyncChangeMapper extends BaseMapper<SyncChange> {
}
