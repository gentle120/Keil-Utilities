import struct


class _Segment:
    def __init__(self, p_type, p_addr, p_vaddr, data):
        self._type = p_type
        self._addr = p_addr
        self._vaddr = p_vaddr
        self._data = data

    def __getitem__(self, key):
        if key == "p_type":
            return self._type
        if key == "p_paddr":
            return self._addr
        if key == "p_vaddr":
            return self._vaddr
        if key == "p_filesz":
            return len(self._data)
        raise KeyError(key)

    def data(self):
        return self._data


class ELFFile:
    """Minimal ELF32 little-endian reader for the pyOCD script test."""

    def __init__(self, stream):
        self._bytes = stream.read()

    def __getitem__(self, key):
        if key == "e_machine":
            return "EM_ARM" if self._bytes[18] == 40 else f"EM_{self._bytes[18]}"
        if key == "e_type":
            return "ET_EXEC" if self._bytes[16] == 2 else f"ET_{self._bytes[16]}"
        raise KeyError(key)

    def iter_segments(self):
        phoff = struct.unpack_from("<I", self._bytes, 28)[0]
        phentsize = struct.unpack_from("<H", self._bytes, 42)[0]
        phnum = struct.unpack_from("<H", self._bytes, 44)[0]
        for index in range(phnum):
            base = phoff + index * phentsize
            p_type, p_offset, p_vaddr, p_paddr, p_filesz = struct.unpack_from("<IIIII", self._bytes, base)
            yield _Segment("PT_LOAD" if p_type == 1 else f"PT_{p_type}",
                           p_paddr, p_vaddr, self._bytes[p_offset:p_offset + p_filesz])
