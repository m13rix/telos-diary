package com.telos.localoplog.app;

/** Bounded, allocation-free separable blur. Each row has its own true sampling radius. */
public final class DiaryBlur {
    private DiaryBlur() {}
    private static int rgb(int r, int g, int b) { return 0xFF000000 | (r << 16) | (g << 8) | b; }

    public static void apply(int[] pixels, int w, int h, int[] radii, int[] scratch, int[] prefix) {
            for (int pass=0;pass<3;pass++) {
                for (int y=0;y<h;y++) {
                    prefix[0]=prefix[1]=prefix[2]=0;
                    for (int x=0;x<w;x++) {
                        int c=pixels[y*w+x], at=(x+1)*3, prev=x*3;
                        prefix[at]=prefix[prev]+((c >>> 16) & 255); prefix[at+1]=prefix[prev+1]+((c >>> 8) & 255); prefix[at+2]=prefix[prev+2]+(c & 255);
                    }
                    int r=radii[y];
                    for (int x=0;x<w;x++) {
                        int a=Math.max(0,x-r), b=Math.min(w,x+r+1), n=b-a;
                        scratch[y*w+x]=rgb((prefix[b*3]-prefix[a*3])/n,(prefix[b*3+1]-prefix[a*3+1])/n,(prefix[b*3+2]-prefix[a*3+2])/n);
                    }
                }
                for (int x=0;x<w;x++) {
                    prefix[0]=prefix[1]=prefix[2]=0;
                    for (int y=0;y<h;y++) {
                        int c=scratch[y*w+x], at=(y+1)*3, prev=y*3;
                        prefix[at]=prefix[prev]+((c >>> 16) & 255); prefix[at+1]=prefix[prev+1]+((c >>> 8) & 255); prefix[at+2]=prefix[prev+2]+(c & 255);
                    }
                    for (int y=0;y<h;y++) {
                        int r=radii[y], a=Math.max(0,y-r), b=Math.min(h,y+r+1), n=b-a;
                        pixels[y*w+x]=rgb((prefix[b*3]-prefix[a*3])/n,(prefix[b*3+1]-prefix[a*3+1])/n,(prefix[b*3+2]-prefix[a*3+2])/n);
                    }
                }
            }
    }
}
