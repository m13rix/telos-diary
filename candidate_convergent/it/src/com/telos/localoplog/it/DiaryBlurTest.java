package com.telos.localoplog.it;

import com.telos.localoplog.app.DiaryBlur;
import java.util.Arrays;

public final class DiaryBlurTest {
    private static int passed;
    private static void check(String name, boolean condition) {
        if (!condition) throw new AssertionError(name);
        passed++; System.out.println("PASS " + name);
    }
    private static void blur(int[] pixels, int w, int h, int[] radii) {
        DiaryBlur.apply(pixels,w,h,radii,new int[w*h],new int[(Math.max(w,h)+1)*3]);
    }
    public static void main(String[] args) {
        int w=64,h=64;
        int[] pixels=new int[w*h], radii=new int[h];
        Arrays.fill(pixels,0xFFA0B0C0); Arrays.fill(radii,12); blur(pixels,w,h,radii);
        check("constant colors and edges stay unchanged", Arrays.stream(pixels).allMatch(c -> c==0xFFA0B0C0));
        for (int y=0;y<h;y++) for (int x=0;x<w;x++) pixels[y*w+x]=x<32?0xFF000000:0xFFFFFFFF;
        int[] original=pixels.clone(); Arrays.fill(radii,0); blur(pixels,w,h,radii);
        check("zero radius is an exact identity", Arrays.equals(original,pixels));
        for (int y=0;y<h;y++) radii[y]=Math.round(12f*(h-1-y)/(h-1));
        blur(pixels,w,h,radii);
        check("top actually mixes neighboring pixels", (pixels[28]&255)>0 && (pixels[35]&255)<255);
        check("bottom edge remains exactly sharp", pixels[(h-1)*w+28]==0xFF000000 && pixels[(h-1)*w+35]==0xFFFFFFFF);
        check("intermediate radius is less blurred", (pixels[28]&255)>(pixels[48*w+28]&255));
        check("blur does not create transparent fringes", Arrays.stream(pixels).allMatch(c -> (c>>>24)==255));
        pixels=original.clone(); Arrays.fill(radii,5); blur(pixels,w,h,radii);
        check("uniform glass blur is translation-consistent", pixels[28]==pixels[40*w+28]);
        check("uniform blur also mixes neighbors", (pixels[28]&255)>0);
        for (int[] shape:new int[][]{{1,1},{1,33},{41,1},{7,19},{19,7}}) {
            int[] small=new int[shape[0]*shape[1]], rs=new int[shape[1]];
            Arrays.fill(small,0xFFACBDDE); Arrays.fill(rs,100);
            blur(small,shape[0],shape[1],rs);
            check("bounded edges "+shape[0]+"x"+shape[1], Arrays.stream(small).allMatch(c -> c==0xFFACBDDE));
        }
        System.out.println("DIARY BLUR RESULT " + passed + " passed, 0 failed");
    }
}
