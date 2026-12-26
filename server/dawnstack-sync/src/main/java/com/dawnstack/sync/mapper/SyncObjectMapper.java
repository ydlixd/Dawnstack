package com.dawnstack.sync.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.dawnstack.sync.entity.SyncObject;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface SyncObjectMapper extends BaseMapper<SyncObject> {
}
